"""Local, deterministic detection. Findings contain locations and rule metadata only."""

from __future__ import annotations

import ast
import base64
import binascii
from bisect import bisect_right
from collections import Counter
from dataclasses import dataclass, field
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import re
import unicodedata
from typing import Callable
from urllib.parse import unquote


MAX_BYTES = 2 * 1024 * 1024
MAX_FINDINGS = 200
RULE_ID = re.compile(r'[a-z][a-z0-9.-]{0,79}', re.ASCII)
ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
BASE58 = {char: index for index, char in enumerate(ALPHABET)}
PDF_HEADER = re.compile(rb'\s*%PDF-\d\.\d')
PDF_STREAM = re.compile(rb'(?m)^\d{1,10}[ \t]+\d{1,5}[ \t]+obj\s*<<([^<>%()]*)>>\s*stream(?:\r\n|[\r\n])')
PDF_STREAM_LENGTH = re.compile(rb'/Length\s+(\d{1,10})\s*(?=/|$)')
PDF_ASCII85_FLATE = re.compile(rb'/Filter\s*\[\s*/ASCII85Decode\s*/FlateDecode\s*\]')
PDF_ASCII85_DATA = re.compile(rb'[\t\n\f\r !-uz]*~>[\t\n\f\r ]*')
PDF_STREAM_END = re.compile(rb'[\t\n\f\r ]*endstream\b')
PDF_XREF_TABLE = re.compile(rb'(?m)^xref[ \t]*\r?\n'
                            rb'(?:\d{1,10} \d{1,10}[ \t]*\r?\n(?:\d{10} \d{5} [nf][ \t]*\r?\n)+)+'
                            rb'(?=trailer[\s<])')
PDF_SYNTAX_WHITESPACE = bytes(value if value in (10, 13) else 32 for value in range(256))


@dataclass(frozen=True)
class Location:
    source: int
    line: int
    column: int
    encoding: str = 'plain'
    page: int | None = None


@dataclass(frozen=True)
class Finding:
    rule: str
    category: str
    confidence: str
    location: Location
    origin: str = 'deterministic'

    @property
    def confirmed_secret(self):
        return self.origin == 'deterministic' and self.category == 'secret' and self.confidence == 'high'


@dataclass
class Report:
    findings: list[Finding] = field(default_factory=list)
    issues: set[str] = field(default_factory=set)
    accept: Callable[[Finding], bool] = field(default=bool, repr=False)

    def add(self, finding):
        if not self.accept(finding) or finding in self.findings:
            return
        if len(self.findings) >= MAX_FINDINGS:
            self.issues.add('finding-limit')
            return
        self.findings.append(finding)

    def extend(self, other):
        self.issues.update(other.issues)
        for finding in other.findings:
            self.add(finding)

    def with_contextual_findings(self, findings):
        """Future classifiers can append signals. Deterministic evidence stays intact."""
        result = Report(self.findings.copy(), self.issues.copy(), self.accept)
        for finding in findings:
            if finding.origin == 'contextual':
                result.add(finding)
        return result


@dataclass(frozen=True)
class Rule:
    id: str
    pattern: re.Pattern
    category: str = 'secret'
    confidence: str = 'high'
    validate: Callable[[str], bool] = bool
    group: int = 0
    ignore_placeholders: bool = False
    minimum_entropy: float = 0


def rx(pattern, flags=0):
    return re.compile(pattern, re.ASCII | flags)


def labeled(names, value):
    # Also matches JSON keys, YAML scalars, environment variables and source assignments.
    return rf'(?i)(?<![\w.-])(?:{names})["\x27]?[ \t]*[:=][ \t]*["\x27]?({value})'


def field_rule(id, names, value, *, category='secret', confidence='high', validate=bool):
    return Rule(id, rx(labeled(names, value)), category, confidence, validate, 1, True)


def placeholder(value):
    folded = value.casefold().strip()
    return (
        folded in {'password', 'passphrase', 'secret', 'token', 'apikey', 'api_key', 'null',
                   'undefined', 'false', 'true', 'none', 'redacted', 'dummy', 'example',
                   'test', 'sample', 'fake', 'changeme', 'change_me', 'placeholder',
                   'your_password', 'your_token', 'your_api_key'}
        or bool(re.fullmatch(r'(?:x{4,}|\*{4,}|0{6,}|<[^<>]+>|\$\{[^{}]+\})', folded))
        or bool(re.fullmatch(r'(?:dummy|fake|example|placeholder|sample|your)[_-](?:password|token|key|secret|value|credential)(?:[_-]\d+)?', folded))
    )


def entropy(value):
    return -sum((count / len(value)) * math.log2(count / len(value))
                for count in Counter(value).values())


def structured_token(value):
    return len(value) >= 16 and entropy(value) >= 3.4 and not re.fullmatch(r'[a-z]+', value)


def quoted_password(value):
    return (len(value.strip()) >= 4 and not placeholder(value)
            and not re.fullmatch(r'\$[a-zA-Z_][a-zA-Z_0-9]*', value))


def literal_password(value):
    return (quoted_password(value)
            and not re.search(r'^<|[(){}\[\]]|^(?:process\.env|os\.environ|secrets\.|settings\.|config\.)', value))


def basic_auth(value):
    try:
        _, separator, password = base64.b64decode(value, validate=True).decode('utf-8').partition(':')
    except ValueError:
        return False
    return bool(separator and password and not placeholder(password))


def b64url(value):
    standard = value.replace('-', '+').replace('_', '/')
    return base64.b64decode(standard + '=' * (-len(standard) % 4), validate=True)


def jose(value):
    parts = value.split('.')
    if len(parts) not in (3, 5):
        return False
    try:
        header = json.loads(b64url(parts[0]))
        algorithm = header.get('alg') if isinstance(header, dict) else None
        return isinstance(algorithm, str) and algorithm.casefold() not in ('', 'none') and all(
            b64url(part) for part in (parts[-1:] if len(parts) == 3 else parts[2:]))
    except (ValueError, RecursionError):
        return False


def stellar_payload(value, version):
    raw = base64.b32decode(value)
    if (len(raw) == 35 and raw[0] == version << 3
            and raw[-2:] == binascii.crc_hqx(raw[:-2], 0).to_bytes(2, 'little')):
        return raw[1:-2]
    return b''


def stellar_seed(value):
    return any(stellar_payload(value, 18))


def generic_token(value):
    if re.fullmatch(r'pk_(?:live|test)_[A-Za-z0-9]{16,160}', value):
        return False
    if re.fullmatch(r'G[A-Z2-7]{55}', value) and stellar_payload(value, 6):
        return False
    return structured_token(value)


def wallet_import(value):
    number = 0
    for char in value:
        number = number * 58 + BASE58[char]
    raw = number.to_bytes((number.bit_length() + 7) // 8, 'big')
    payload, checksum = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4] != checksum:
        return False
    if len(payload) == 78:
        return payload[45] == 0 and any(payload[46:])
    return (len(payload) in (33, 34) and payload[0] in (0x80, 0xEF)
            and (len(payload) == 33 or payload[-1] == 1) and any(payload[1:33]))


@lru_cache(maxsize=1)
def mnemonic_words():
    resource = Path(__file__).with_name('bip39-english.json')
    words = json.loads(resource.read_text(encoding='utf-8'))['words'].split()
    if len(set(words)) != 2048 or len(words) != 2048:
        raise ValueError('Invalid BIP-39 word list.')
    return {word: index for index, word in enumerate(words)}


def mnemonic_checksum(indices):
    packed = 0
    for index in indices:
        packed = (packed << 11) | index
    checksum_bits = len(indices) // 3
    seed_entropy = (packed >> checksum_bits).to_bytes(checksum_bits * 4, 'big')
    if not any(seed_entropy) or all(byte == 255 for byte in seed_entropy):
        return False  # Canonical all-zero and all-one vectors.
    return packed & ((1 << checksum_bits) - 1) == hashlib.sha256(seed_entropy).digest()[0] >> (8 - checksum_bits)


def card(value):
    digits = re.sub(r'\D', '', value)
    if not 13 <= len(digits) <= 19 or len(set(digits)) < 3:
        return False
    if digits in {'4242424242424242', '4000000000000002', '5555555555554444',
                  '4012888888881881', '378282246310005', '6011111111111117',
                  '4111111111111111', '3566002020360505'}:
        return False
    return sum((int(char) * (1 + index % 2) - (9 if index % 2 and char > '4' else 0))
               for index, char in enumerate(reversed(digits))) % 10 == 0


def ssn(value):
    digits = re.sub(r'\D', '', value)
    return (len(digits) == 9 and digits[:3] not in {'000', '666'} and digits[0] != '9'
            and digits[3:5] != '00' and digits[5:] != '0000'
            and digits not in {'078051120', '123456789', '219099999'})


def iban(value):
    compact = value.replace(' ', '').upper()
    if not 15 <= len(compact) <= 34:
        return False
    rotated = compact[4:] + compact[:4]
    numeric = ''.join(char if char.isdigit() else str(ord(char) - 55) for char in rotated)
    return int(numeric) % 97 == 1


def routing_number(value):
    return (value != '000000000' and value[:2] in
            {f'{prefix:02d}' for prefix in (*range(13), *range(21, 33), *range(61, 73), 80)}
            and sum(int(char) * weight for char, weight in zip(value, (3, 7, 1) * 3)) % 10 == 0)


def phone(value):
    digits = re.sub(r'\D', '', value)
    if len(set(digits)) < 4:
        return False
    national = digits[1:] if len(digits) == 11 and digits.startswith('1') else digits
    if len(national) == 10 and national[3:6] == '555' and 100 <= int(national[-4:]) <= 199:
        return False  # Reserved North American fictional numbers.
    return 8 <= len(digits) <= 15


def email(value):
    local, _, domain = value.rpartition('@')
    domain = domain.lower()
    if ((domain == 'github.com' and local.lower() == 'noreply') or
            (domain == 'users.noreply.github.com' and re.fullmatch(r'(?:\d+\+)?[a-z0-9][a-z0-9-]*', local, re.I))):
        return False
    return (domain not in {'example.com', 'example.org', 'example.net', 'localhost'}
            and not domain.endswith(('.example', '.invalid', '.test', '.localhost')))


EMAIL_DOMAIN_LABEL = r'[^\W_](?:[\w-]{0,61}[^\W_])?'
EMAIL_DOMAIN_SUFFIX = r'(?:[^\W\d_]{2,63}|xn--[a-z0-9-]{2,59})'
OBFUSCATED_AT = r'(?:[ \t]*(?:\[[ \t]*at[ \t]*\]|\([ \t]*at[ \t]*\))[ \t]*|[ \t]+at[ \t]+)'
# A literal period must touch both labels so sentence punctuation cannot join them.
OBFUSCATED_DOT = r'(?:\.|[ \t]*(?:\[[ \t]*dot[ \t]*\]|\([ \t]*dot[ \t]*\))[ \t]*|[ \t]+dot[ \t]+)'


def encrypted_or_armored_key(value):
    body = value.split('-----', 4)[2]
    payload = ''.join(line.strip() for line in body.splitlines()
                      if ':' not in line and not line.startswith('='))
    try:
        raw = base64.b64decode(payload, validate=True)
    except ValueError:
        return False
    return len(raw) >= 24 and len(set(raw)) > 3


PEM = rx(r'-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[ \t\r\n]+'
         r'[\s\S]{20,131072}?-----END \1-----')
VALUE = r'[^\s"\x27`;,<>]{4,256}'
PHONE = r'(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]?\d{2,4}[ .-]?\d{3,5}(?![\d.+-])'
STREET = (
    r'(?:\b\d{1,6}[A-Z]?(?:[-/]\d{1,6})?[ \t]+(?:[\w.\x27’#-]+[ \t]+){1,7}'
    r'(?:Street|St|Road|Rd|Avenue|Ave|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|'
    r'Terrace|Ter|Pl|Place|Crescent|Cres|Close|Circle|Cir|Parkway|Pkwy|Highway|Hwy|'
    r'Trail|Trl|Square|Sq|Rue|Strasse|Straße)\b\.?'
    r'|\b(?:p\.?[ \t]*o\.?[ \t]*box|post office box|apartado postal|case postale)[ \t]+\d+\b'
    r'|\b(?:rue|avenue|boulevard|chemin|calle|avenida|via|viale|rua|estrada|strada|straat)'
    r'[ \t]+(?:[^\W\d_][\w.\x27’-]*[ \t]+){1,6}\d{1,6}[A-Z]?\b'
    r'|\b\d{1,6}[ \t]+(?:rue|avenue|boulevard|chemin|calle|avenida|via|rua)'
    r'[ \t]+[^\W\d_][\w.\x27’-]*(?:[ \t]+[^\W\d_][\w.\x27’-]*){0,5}'
    r'|\b[\w.\x27’-]+(?:straße|strasse|weg|gasse|platz|straat|laan|plein)[ \t]+\d{1,6}[A-Z]?\b)'
)
SEPARATOR = r'[ _-]*'

RULES = (
    Rule('private-key', PEM, validate=encrypted_or_armored_key),
    Rule('stellar-secret-seed', rx(r'(?<!\w)S[A-Z2-7]{55}(?!\w)'), validate=stellar_seed),
    Rule('wallet-private-key', rx(r'(?<!\w)(?:[xtyYzZuUvV]prv[1-9A-HJ-NP-Za-km-z]{107}|'
                                 r'[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51})(?!\w)'), validate=wallet_import),
    field_rule('raw-signing-key', r'(?:[\w-]+[_-])?(?:private[_-]?key|signing[_-]?key|secret[_-]?seed)',
               r'(?:0x)?[0-9a-f]{64}(?![\da-f])', validate=lambda value: len(set(value.removeprefix('0x'))) > 4),
    Rule('aws-access-key', rx(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b'),
         validate=lambda value: value != 'AKIAIOSFODNN7EXAMPLE' and structured_token(value)),
    field_rule('aws-secret-key', r'aws[_-]?secret[_-]?access[_-]?key', r'[A-Za-z0-9/+=]{40}(?![\w/+=])',
               validate=structured_token),
    Rule('github-token', rx(r'\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,100})(?!\w)'),
         validate=structured_token),
    Rule('gitlab-token', rx(r'\bgl(?:pat|rt|cbt|ptt)-[\w-]{20,100}(?![\w-])'), validate=structured_token),
    Rule('slack-token', rx(r'\bxox[baprs]-[\w-]{12,160}(?![\w-])'), validate=structured_token),
    Rule('stripe-secret-key', rx(r'\b(?:sk_live|rk_live|whsec)_[A-Za-z0-9]{16,160}(?!\w)'), validate=structured_token),
    Rule('stripe-test-key', rx(r'\b(?:sk_test|rk_test)_[A-Za-z0-9]{16,160}(?!\w)'), validate=structured_token),
    Rule('anthropic-key', rx(r'\bsk-ant-(?:api\d{2}|admin\d{2})-[\w-]{40,180}(?![\w-])'),
         validate=structured_token),
    Rule('openai-key', rx(r'\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,220}(?![\w-])'),
         validate=structured_token),
    Rule('google-api-key', rx(r'\bAIza[\w-]{35}(?![\w-])'), validate=structured_token),
    Rule('google-oauth-secret', rx(r'\bGOCSPX-[\w-]{20,80}(?![\w-])'), validate=structured_token),
    Rule('google-oauth-token', rx(r'\bya29\.[\w-]{20,200}(?![\w-])'), validate=structured_token),
    Rule('npm-token', rx(r'\bnpm_[A-Za-z0-9]{36}(?!\w)'), validate=structured_token),
    Rule('pypi-token', rx(r'\bpypi-[\w-]{40,512}(?![\w-])'), validate=structured_token),
    Rule('hugging-face-token', rx(r'\bhf_[A-Za-z0-9]{30,80}(?!\w)'), validate=structured_token),
    Rule('digitalocean-token', rx(r'\bdo(?:pat|o_v1|r_v1)_[a-f0-9]{64}(?!\w)'), validate=structured_token),
    Rule('discord-token', rx(r'\b[MN][\w-]{22,27}\.[\w-]{6}\.[\w-]{27,100}(?![\w-])')),
    Rule('sendgrid-token', rx(r'\bSG\.[\w-]{22}\.[\w-]{43}(?![\w-])')),
    Rule('shopify-token', rx(r'\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}(?!\w)'), validate=structured_token),
    Rule('jwt', rx(r'(?<![\w.-])eyJ[\w-]{5,1024}\.(?:[\w-]{0,4096}\.)?[\w-]{1,4096}'
                   r'\.[\w-]{12,4096}(?:\.[\w-]{12,1024})?(?![\w.-])'), validate=jose),
    Rule('basic-auth', rx(r'(?i)\b(?:proxy-)?authorization["\x27]?\s*[:=]\s*["\x27]?'
                          r'Basic[ \t]+([A-Za-z0-9+/=]{4,1024})'), validate=basic_auth, group=1),
    Rule('bearer-token', rx(r'(?i)\b(?:proxy-)?authorization["\x27]?\s*[:=]\s*["\x27]?'
                            r'(?:Bearer|Token|Negotiate)[ \t]+([\w./+=~-]{8,4096})'),
         validate=literal_password, group=1),
    Rule('database-uri', rx(r'(?i)\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|'
                             r'rediss?|mssql|sqlserver|amqps?|cassandra|oracle(?:\+\w+)?)(?:\+\w+)?://'
                             r'[^\s"\x27:@/]{0,256}:([^\s"\x27@/]{1,512})@[^\s"\x27,;<>]+'),
         validate=lambda value: not placeholder(unquote(value)) and not re.search(r'\$[\w{]|[<>]', unquote(value)), group=1),
    field_rule('password', r'(?:[\w-]+[_-])?(?:password|passwd|passphrase|pwd)', VALUE, validate=literal_password),
    Rule('password', rx(r'(?i)(?<![\w.-])(?:[\w-]+[_-])?(?:password|passwd|passphrase|pwd)'
                        r'["\x27]?[ \t]*[:=][ \t]*(["\x27])([^\r\n]{4,256}?)\1'),
         validate=quoted_password, group=2),
    Rule('serialized-credential', rx(r'(?i)(?:<(password|passwd|client[_-]?secret|api[_-]?key)>|'
                                     r'<key>(?:password|passwd|client[_-]?secret|api[_-]?key)</key>'
                                     r'\s*<string>)([^\r\n<]{4,256})(?:</\1>|</string>)'),
         validate=quoted_password, group=2),
    field_rule('oauth-credential', r'(?:[\w-]+[_-])?(?:client|consumer)[_-]?secret', VALUE, validate=literal_password),
    field_rule('generic-secret', r'(?:[\w-]+[_-])?(?:api[_-]?key|(?:access|refresh|session|auth)[_-]?token|'
               r'auth[_-]?key|secret[_-]?key|signing[_-]?secret|token|secret)', VALUE,
               confidence='medium', validate=generic_token),
    Rule('private-email', re.compile(r"(?i)(?<![\w.!#$%&'*+/=?^\x60{|}~@-])"
                              r"[\w.!#$%&'*+/=?^\x60{|}~-]{1,64}@"
                              rf"(?:{EMAIL_DOMAIN_LABEL}\.){{1,8}}{EMAIL_DOMAIN_SUFFIX}(?![\w@-])"),
         'pii', 'medium', email),
    Rule('obfuscated-email', re.compile(rf'(?i)\b[\w.%+-]{{1,64}}{OBFUSCATED_AT}'
                                 rf'(?:{EMAIL_DOMAIN_LABEL}{OBFUSCATED_DOT}){{1,8}}'
                                 rf'{EMAIL_DOMAIN_SUFFIX}(?![\w@-])'), 'pii', 'medium'),
    Rule('telephone', rx(r'(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})'
                         r'[ .-]?[2-9]\d{2}[ .-]\d{4}(?![\d.+-])'), 'pii', 'medium', phone),
    field_rule('telephone', r'(?:private[_-]?|mobile[_-]?|home[_-]?)phone(?:[_-]?number)?|telephone|mobile',
               PHONE, category='pii', confidence='medium', validate=phone),
    Rule('international-telephone', rx(r'(?<![\w+])\+[1-9]\d{0,2}(?:[ .-]?\d){7,14}(?![\d.+-])'),
         'pii', 'medium', phone),
    Rule('residential-address', re.compile(STREET, re.I), 'pii', 'medium'),
    field_rule('residential-address', r'(?:home|residential|street|mailing|physical|postal|billing|shipping)[ _-]?address|address[ _-]?line[ _-]?[12]',
               r'[^\r\n"\x27;}]{8,180}', category='pii', confidence='medium',
               validate=lambda value: any(char.isdigit() for char in value) and any(char.isalpha() for char in value)),
    Rule('us-ssn', rx(r'(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])'), 'pii', 'high', ssn),
    field_rule('us-ssn', r'ssn|social[ _-]?security(?:[ _-]?number)?', r'\d{9}(?!\d)',
               category='pii', validate=ssn),
    field_rule('government-id', rf'(?:passport|(?:driver{SEPARATOR}(?:\x27?s{SEPARATOR})?)?licen[cs]e|'
               rf'national{SEPARATOR}id|government{SEPARATOR}id|tax{SEPARATOR}id|itin|ein|aadhaar|'
               rf'(?:national|social){SEPARATOR}insurance)'
               rf'(?:{SEPARATOR}(?:number|no|id))?', r'[a-z0-9][a-z0-9 -]{3,24}',
               category='pii', confidence='medium', validate=lambda value: any(char.isdigit() for char in value)),
    field_rule('date-of-birth', r'dob|birth[_-]?date|date[_-]?of[_-]?birth',
               r'(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})(?!\d)',
               category='pii', confidence='medium'),
    field_rule('personal-name', r'(?:legal|full|patient|cardholder)[_-]?name', r"[a-z]+(?:[ .'-]+[a-z]+){1,5}",
               category='pii', confidence='medium'),
    field_rule('medical-id', r'mrn|medical[_-]?record[_-]?(?:number|id)|insurance[_-]?member[_-]?id',
               r'[a-z0-9-]{5,32}', category='pii', confidence='medium',
               validate=lambda value: any(char.isdigit() for char in value)),
    Rule('payment-card', rx(r'(?<![\w])(?:\d[ -]?){12,18}\d(?!\d)'), 'financial', 'high', card),
    Rule('iban', rx(r'(?<!\w)[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?!\w)'),
         'financial', 'high', iban),
    field_rule('bank-routing-number', r'(?:bank[_-]?|aba[_-]?)?routing[_-]?(?:number|no)?',
               r'\d{9}(?!\d)', category='financial', validate=routing_number),
    field_rule('bank-account-number', r'(?:bank|checking|savings|ach)[ _-]?account(?:[ _-]?number)?|account[ _-]?number',
               r'\d{5,17}(?!\d)', category='financial', confidence='medium',
               validate=lambda value: len(set(value)) > 2),
    field_rule('card-security-code', r'card[_-]?(?:verification|security)[_-]?code|cvv2?|cvc2?',
               r'\d{3,4}(?!\d)', category='financial', confidence='medium'),
)
PUBLIC_LABEL = rx(r'(?i)\b(?:public|support|office|business)[ _-]?(?:email|phone|address|contact)'
                  r'["\x27]?\s*[:=][ \t]*["\x27]?$')
GITHUB_REPOSITORY_PATH = rx(r'`*[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9_.-]+(?:/[a-z0-9_.-]+)*', re.I)
GITHUB_USES = rx(r'[ \t]*(?:-[ \t]+)?uses:[ \t]*["\x27]?')
VERSION_PRERELEASE = rx(r'(?:v\d+(?:\.\d+){0,2}|\d+\.\d+\.\d+)-[a-z0-9-]+(?:\.[a-z0-9-]+)*', re.I)
ENCODED = rx(r'(?<![A-Za-z0-9_+/-])(?:[A-Za-z0-9_+/-]{20,262144}={0,2})(?![A-Za-z0-9_+/-])')
ESCAPED = rx(r'\\(?:[nrt/"\\]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})')
PERCENT = rx(r'%[0-9a-fA-F]{2}')
WORD = rx(r'(?<!\w)[a-z]{3,8}(?:[ \t\r\n,;"\x27\[\]-]+[a-z]{3,8}){11,}(?!\w)', re.I)
WORD_PART = rx(r'[a-z]{3,8}', re.I)


def nonliteral_runtime_call(text, match):
    """Recognize a generic assignment to an actual call, not a config scalar."""
    start, offset = match.start(), match.start(1)
    line_start = text.rfind('\n', 0, start) + 1
    if start - line_start > 40:
        return False
    head = text[line_start:start]
    # Require a statement boundary and an unquoted assignment. If this could
    # instead be JSON, YAML, a shell value or a quoted string, keep scanning.
    if not re.fullmatch(r'[ \t]*(?:(?:const|let|var)[ \t]+)?', head):
        return False
    if not re.fullmatch(r'[a-zA-Z_][a-zA-Z_0-9]*[ \t]*=[ \t]*', text[start:offset]):
        return False
    end = text.find('\n', offset)
    end = len(text) if end < 0 else end
    if end - start > 1024:
        return False
    try:
        statements = ast.parse(text[start:end].rstrip()).body
    except (SyntaxError, ValueError, RecursionError):
        return False
    if len(statements) != 1 or not isinstance(statements[0], ast.Assign):
        return False
    value = statements[0].value
    return (isinstance(value, ast.Call) and isinstance(value.func, (ast.Attribute, ast.Name))
            and not any(isinstance(node, (ast.Constant, ast.JoinedStr)) for node in ast.walk(value)))


def rule_matches(rule, value, prefix, *, trust_public_labels=True):
    if rule.ignore_placeholders and placeholder(value):
        return False
    if rule.id == 'private-email':
        path, _, ref = value.rpartition('@')
        # Slash is also legal in an email local part. Require a workflow field or a prerelease tag.
        if GITHUB_REPOSITORY_PATH.fullmatch(path) and (
                GITHUB_USES.fullmatch(prefix) or VERSION_PRERELEASE.fullmatch(ref)):
            return False
    if trust_public_labels and rule.category == 'pii' and rule.id in {
            'private-email', 'obfuscated-email', 'telephone', 'international-telephone', 'residential-address'}:
        if PUBLIC_LABEL.search(prefix):
            return False
    return rule.validate(value)


def custom_rules(config):
    if not isinstance(config, list) or len(config) > 64:
        raise ValueError('Invalid sensitive scan rules.')
    result = []
    names = set()
    for item in config:
        if not isinstance(item, dict):
            raise ValueError('Invalid sensitive scan rule.')
        name, pattern = item.get('id'), item.get('regex')
        category, group = item.get('category', 'secret'), item.get('group', 0)
        minimum = item.get('entropy', 0)
        if (not isinstance(name, str) or not RULE_ID.fullmatch(name) or name in names
                or not isinstance(pattern, str) or not 1 <= len(pattern) <= 1024
                or category not in ('secret', 'pii', 'financial') or type(group) is not int
                or type(minimum) not in (int, float) or not 0 <= minimum <= 8):
            raise ValueError('Invalid sensitive scan rule.')
        try:
            compiled = rx(pattern)
        except re.error:
            raise ValueError('Invalid sensitive scan pattern.') from None
        if not 0 <= group <= compiled.groups:
            raise ValueError('Invalid sensitive scan capture group.')
        names.add(name)
        result.append(Rule('custom.' + name, compiled, category,
                           validate=lambda value, threshold=minimum: entropy(value) >= threshold,
                           group=group, ignore_placeholders=True, minimum_entropy=minimum))
    return tuple(result)


def pdf_scan_text(raw):
    # The native PDF detector receives the original bytes. In the generic text
    # pass, blank ASCII85-wrapped compressed data and cross-reference offsets.
    # Preserve line breaks and columns so findings in surrounding text still map.
    pieces = []
    cursor = 0
    for stream in PDF_STREAM.finditer(raw):
        if stream.start() < cursor:
            continue
        dictionary = stream[1]
        length = PDF_STREAM_LENGTH.search(dictionary)
        if not length or not PDF_ASCII85_FLATE.search(dictionary):
            continue
        start = stream.end()
        end = start + int(length[1])
        if not PDF_STREAM_END.match(raw, end) or not PDF_ASCII85_DATA.fullmatch(raw, start, end):
            continue
        pieces.extend((raw[cursor:start], raw[start:end].translate(PDF_SYNTAX_WHITESPACE)))
        cursor = end
    if pieces:
        pieces.append(raw[cursor:])
        raw = b''.join(pieces)
    return PDF_XREF_TABLE.sub(lambda table: table[0].translate(PDF_SYNTAX_WHITESPACE), raw)


def text_content(raw):
    if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
        try:
            return raw.decode('utf-16')
        except UnicodeError:
            return None
    if b'\x00' in raw or sum(byte < 32 and byte not in (9, 10, 13) for byte in raw[:8192]) > 4:
        return None
    if PDF_HEADER.match(raw, 0, 1024):
        raw = pdf_scan_text(raw)
    return raw.decode('utf-8-sig', errors='replace')


def decoded_escape(match):
    value = match[0][1:]
    if value[0] in ('u', 'x'):
        return chr(int(value[1:], 16))
    return {'n': '\n', 'r': '\r', 't': '\t'}.get(value, value)


def decoded_variants(text):
    if PERCENT.search(text) or ESCAPED.search(text):
        for line in re.finditer(r'[^\n]+', text):
            value = line[0]
            if PERCENT.search(value):
                yield unquote(value), 'url', line.start()
            if ESCAPED.search(value):
                yield ESCAPED.sub(decoded_escape, value), 'escaped', line.start()
    for match in ENCODED.finditer(text):
        value = match[0]
        if len(value) > 262144:
            continue
        try:
            if len(value) % 2 == 0 and re.fullmatch(r'[a-fA-F0-9]+', value):
                raw = bytes.fromhex(value)
                encoding = 'hex'
            else:
                raw = b64url(value)
                encoding = 'base64'
            yield raw, encoding, match.start()
        except ValueError:
            continue


def der_element(data, offset):
    if offset + 2 > len(data):
        raise ValueError
    tag, length = data[offset:offset + 2]
    offset += 2
    if length > 127:
        width = length - 128
        if not 1 <= width <= 4 or offset + width > len(data):
            raise ValueError
        length = int.from_bytes(data[offset:offset + width], 'big')
        offset += width
    end = offset + length
    if end > len(data):
        raise ValueError
    return tag, data[offset:end], end


def binary_key(data):
    if data.startswith(b'openssh-key-v1\x00') and len(data) >= 64:
        return True
    if data[:1] != b'\x30':
        return False
    try:
        _, sequence, end = der_element(data, 0)
        if end != len(data):
            return False
        tags, elements, offset = [], [], 0
        while offset < len(sequence) and len(tags) <= 10:
            tag, element, offset = der_element(sequence, offset)
            tags.append(tag)
            elements.append(element)
        if offset != len(sequence) or not tags:
            return False
        if tags[:1] == [2] and elements[0] in (b'\x00', b'\x01'):
            return (tags == [2] * 9 and len(elements[3]) >= 32
                    or tags[:3] == [2, 48, 4] and len(elements[2]) >= 16
                    or tags[:2] == [2, 4] and elements[0] == b'\x01' and len(elements[1]) in (24, 28, 32, 48, 66))
        # PKCS#8 encrypted private key. A sequence and an octet string alone
        # are ambiguous, so also require the PKCS#5 PBES OID prefix.
        return tags == [48, 4] and elements[0].startswith(bytes.fromhex('06092a864886f70d0105'))
    except ValueError:
        return False


def jwk_private(obj):
    if not isinstance(obj, dict):
        return False
    kind = obj.get('kty')
    members = {'RSA': ('n', 'e', 'd'), 'EC': ('crv', 'x', 'y', 'd'),
               'OKP': ('crv', 'x', 'd'), 'oct': ('k',)}
    if not isinstance(kind, str) or kind not in members:
        return False
    key = obj.get('k' if kind == 'oct' else 'd')
    return (all(isinstance(obj.get(member), str) and obj[member] for member in members[kind])
            and structured_token(key))


JWK = rx(r'\{[^{}]{0,8192}"kty"\s*:\s*"[^"{}]+"[^{}]{0,8192}\}')
KEY_ARRAY = rx(labeled(r'(?:private[_-]?key|secret[_-]?key|keypair|signing[_-]?key)',
                       r'\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*,?\s*\]'))


class Scanner:
    def __init__(self, rules=(), *, credentials=True, pii=True, allow_email=None, trust_public_labels=True):
        self.rules = (*(rule for rule in RULES if (credentials if rule.category == 'secret' else pii)), *rules)
        self.credentials = credentials
        self.allow_email = allow_email
        self.trust_public_labels = trust_public_labels

    def scan(self, content: bytes, source: int = 0, *, max_bytes=MAX_BYTES) -> Report:
        report = Report()
        if len(content) > max_bytes:
            report.issues.add('file-size-limit')
        elif binary_key(content):
            if self.credentials:
                report.add(Finding('binary-private-key', 'secret', 'high', Location(source, 1, 1)))
        else:
            plain = text_content(content)
            if plain is None:
                report.issues.add('unsupported-binary')
            else:
                self.scan_text(plain, source, report)
        return report

    def scan_text(self, plain, source, report):
        # Normalize compatibility characters; columns refer to normalized text.
        plain = unicodedata.normalize('NFKC', plain)
        line_starts = [0, *(match.end() for match in re.finditer('\n', plain))]
        seen = set()
        remaining = len(plain) * 4 + 65536
        decoded_count = 0

        def inspect(text, enc='plain', anchor=None, depth=0):
            nonlocal remaining, decoded_count
            if len(report.findings) >= MAX_FINDINGS and 'finding-limit' in report.issues:
                return

            def emit(rule, category, confidence, offset, value):
                at = offset if anchor is None else anchor
                line = bisect_right(line_starts, at)
                column = at - line_starts[line - 1] + 1
                signature = (rule, line, column, value)
                if signature not in seen:
                    seen.add(signature)
                    report.add(Finding(rule, category, confidence, Location(source, line, column, enc)))

            for rule in self.rules:
                for match in rule.pattern.finditer(text):
                    value = match[rule.group]
                    if not value:
                        continue
                    offset = match.start(rule.group)
                    prefix = text[max(text.rfind('\n', max(0, offset - 120), offset) + 1, offset - 120, 0):offset]
                    if (rule.id == 'private-email' and self.allow_email and
                            self.allow_email(text, offset, match.end(rule.group), value)):
                        continue
                    if (rule.id == 'generic-secret' and any(rule is builtin for builtin in RULES)
                            and nonliteral_runtime_call(text, match)):
                        continue
                    if rule_matches(rule, value, prefix, trust_public_labels=self.trust_public_labels):
                        emit(rule.id, rule.category, rule.confidence, offset, value)
                    if 'finding-limit' in report.issues:
                        return
            for match in JWK.finditer(text) if self.credentials else ():
                try:
                    obj = json.loads(match[0])
                except (ValueError, RecursionError):
                    continue
                if jwk_private(obj):
                    emit('jwk-private-key', 'secret', 'high', match.start(), match[0])
            for match in KEY_ARRAY.finditer(text) if self.credentials else ():
                values = [int(number) for number in re.findall(r'\d+', match[1])]
                if max(values) <= 255 and len(set(values[:32])) > 4:
                    emit('keypair-byte-array', 'secret', 'high', match.start(1), match[1])
            for match in WORD.finditer(text) if self.credentials else ():
                words = mnemonic_words()
                run = []
                for word in WORD_PART.finditer(text, match.start(), match.end()):
                    index = words.get(word[0].lower())
                    if index is None:
                        run.clear()
                        continue
                    run.append((index, word.start()))
                    run = run[-24:]
                    for size in (24, 21, 18, 15, 12):
                        if len(run) >= size and mnemonic_checksum([item[0] for item in run[-size:]]):
                            start = run[-size][1]
                            emit('recovery-phrase', 'secret', 'high', start, text[start:word.end()])
                            run.clear()
                            break
            if depth == 2:
                return
            for decoded, encoding, offset in decoded_variants(text):
                if decoded == text:
                    continue
                codec = encoding if depth == 0 else enc + '+' + encoding
                loc = offset if anchor is None else anchor
                if isinstance(decoded, bytes):
                    if binary_key(decoded):
                        if self.credentials:
                            line = bisect_right(line_starts, loc)
                            report.add(Finding('binary-private-key', 'secret', 'high',
                                               Location(source, line, loc - line_starts[line - 1] + 1, codec)))
                        continue
                    decoded = text_content(decoded)
                    if decoded is None or len(decoded) < 8 or '\ufffd' in decoded:
                        continue
                decoded_count += 1
                remaining -= len(decoded)
                if decoded_count > 1024 or remaining < 0:
                    report.issues.add('decode-limit')
                    break
                inspect(unicodedata.normalize('NFKC', decoded), codec, loc, depth + 1)

        inspect(plain)
