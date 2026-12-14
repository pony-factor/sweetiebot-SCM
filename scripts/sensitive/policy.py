"""Resolve locally managed sensitive-content policy for a Git destination."""

from dataclasses import dataclass, field
import hashlib
import json
import re
from urllib.parse import urlsplit

from sensitive_context import local_model_tag
from sensitive_scan import Scanner, custom_rules
from toolkit_settings import read_git_string

POLICY_KEY = 'sweetiebot.sensitive-content-policies'
SWITCHES = ('credentials', 'pii', 'images', 'documents', 'background')
MODELS = ('textModel', 'visionModel')
ENFORCEMENT = ('audit', 'review', 'block')
SEGMENT = r'[a-z0-9_][a-z0-9_.-]{0,79}'
HOST = r'[a-z0-9][a-z0-9.-]{0,252}(?::[0-9]{1,5})?'
EMAIL = r"[A-Za-z0-9.!#$%&'+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+"
IDENTITY = re.compile(r'([^<>\r\n]{1,100}) <(' + EMAIL + r')>')
MAX_POLICY_BYTES = 64 * 1024
SCOPES = ('organization', 'repository')
PROHIBITED_EXTENSIONS = ('.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk', '.pvk')
PROHIBITED_DIRECTORIES = ('.ssh', '.gnupg', '.aws', '.kube')
FILE_POLICY_LISTS = ('prohibitedExtensions', 'prohibitedDirectories')
FILE_POLICY_LIMITS = {'maxFileBytes': 12 * 1024 * 1024, 'maxPathBytes': 260}


def digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def canonical_scope(value, depth):
    if not isinstance(value, str):
        raise ValueError('Use a host-qualified organization or repository name.')
    host, separator, path = value.strip().partition('/')
    host = host.lower()
    if host == 'github.com':
        path = path.lower()
    if depth == 2:
        path = path.removesuffix('.git')
    name = host + separator + path
    if not re.fullmatch(HOST + (r'/' + SEGMENT) * depth, name, re.IGNORECASE | re.ASCII) or any(
            part in ('.', '..') for part in name.split('/')):
        raise ValueError('Use host/organization or host/organization/repository.')
    return name


def destination_scopes(url):
    """Use the negotiated push URL. Discard credentials and ignore unknown formats."""
    try:
        if '://' in url:
            parsed = urlsplit(url)
            if parsed.scheme not in ('https', 'http', 'ssh', 'git') or not parsed.hostname:
                return ()
            if parsed.query or parsed.fragment:
                return ()
            host = parsed.hostname
            if parsed.port and parsed.port != {'https': 443, 'http': 80, 'ssh': 22, 'git': 9418}[parsed.scheme]:
                host += ':' + str(parsed.port)
            path = parsed.path.removeprefix('/').removesuffix('/')
        else:
            match = re.fullmatch(r'(?:[^@/:]+@)?(' + HOST + r'):([^:]+)', url)
            if not match:
                return ()
            host, path = match.groups()
            path = path.removeprefix('/').removesuffix('/')
        repository = canonical_scope(f'{host}/{path}', 2)
    except ValueError:
        return ()
    return digest(repository.rsplit('/', 1)[0]), digest(repository)


def validate_layer(raw, *, public=False, repository=False):
    allowed = {*SWITCHES, *MODELS, *FILE_POLICY_LISTS, *FILE_POLICY_LIMITS,
               'enforcement', 'customPatterns', 'publicEmails', 'contributorIdentities'}
    if repository:
        allowed.update(('visibility', 'syntheticFixtureDigests'))
    if not isinstance(raw, dict) or raw.keys() - allowed:
        raise ValueError('A sensitive content policy has an unsupported field.')
    for key, value in raw.items():
        if key in SWITCHES and type(value) is not bool:
            raise ValueError('Choose On, Off, or Inherit for this detector.')
        if key in SWITCHES and public and not value:
            raise ValueError('The public policy can enable detectors. Choose Inherit to leave a detector unchanged.')
        if key in MODELS:
            if not isinstance(value, str) or (public and not value):
                raise ValueError('Choose an installed local model, Off, or Inherit. The public policy cannot disable a model.')
            if value:
                local_model_tag(value)
        if key == 'enforcement' and (value not in ENFORCEMENT or (public and value == 'audit')):
            raise ValueError('Select a valid sensitive content enforcement mode.')
        if key == 'visibility' and value not in ('private', 'public'):
            raise ValueError('Select Public, Private, or Unknown visibility.')
        if key == 'customPatterns':
            custom_rules(value)
        if key == 'syntheticFixtureDigests' and (not isinstance(value, list) or len(value) > 64 or any(
                not isinstance(entry, str) or not re.fullmatch(r'[a-f0-9]{64}', entry) for entry in value)):
            raise ValueError('Enter exact lowercase SHA-256 digests for reviewed synthetic fixtures.')
        if key in FILE_POLICY_LISTS:
            pattern = r'\.[A-Za-z0-9][A-Za-z0-9._+-]{0,63}' if key == 'prohibitedExtensions' else r'[A-Za-z0-9_.+-]{1,64}'
            if (not isinstance(value, list) or len(value) > 64 or any(
                    not isinstance(entry, str) or entry in ('.', '..') or not re.fullmatch(pattern, entry)
                    for entry in value)):
                raise ValueError('Enter literal file extensions beginning with a dot or single directory names.')
        if key in FILE_POLICY_LIMITS and (type(value) is not int or not 1 <= value <= FILE_POLICY_LIMITS[key]):
            raise ValueError('Enter a positive file limit no greater than the built-in maximum.')
        if key in ('publicEmails', 'contributorIdentities'):
            pattern = re.compile(EMAIL) if key == 'publicEmails' else IDENTITY
            if (not isinstance(value, list) or len(value) > 64 or
                    any(not isinstance(item, str) or not pattern.fullmatch(item) for item in value)):
                raise ValueError('Use exact email addresses or Name <email> entries. Wildcards and domains are unsupported.')
    return raw


def parse_policies(raw):
    if not isinstance(raw, str) or len(raw.encode('utf-8')) > MAX_POLICY_BYTES:
        raise ValueError('Sensitive content policies exceed the size limit.')
    try:
        value = json.loads(raw or '{}')
    except (ValueError, RecursionError):
        raise ValueError('Sensitive content policies contain invalid JSON.') from None
    if not isinstance(value, dict) or value.keys() - {'global', 'public', *SCOPES}:
        raise ValueError('Invalid sensitive content policy scopes.')
    result = {}
    for name, layer in value.items():
        if name not in SCOPES:
            result[name] = validate_layer(layer, public=name == 'public')
            continue
        if not isinstance(layer, dict) or len(layer) > 64:
            raise ValueError('Too many scoped sensitive content policies.')
        policies = {}
        for key, policy in layer.items():
            scope = canonical_scope(key, SCOPES.index(name) + 1)
            if scope in policies:
                raise ValueError('Each organization or repository can have one policy.')
            policies[scope] = validate_layer(policy, repository=name == 'repository')
        result[name] = policies
    return result


def email_key(value):
    name, _, domain = value.rpartition('@')
    return name + '@' + domain.lower()


@dataclass
class ScanPolicy:
    credentials: bool = True
    pii: bool = True
    images: bool = True
    documents: bool = True
    background: bool = False
    textModel: str = ''
    visionModel: str = ''
    enforcement: str = 'review'
    strict_public: bool = False
    rules: tuple = ()
    public_emails: frozenset = field(default_factory=frozenset)
    contributor_identities: frozenset = field(default_factory=frozenset)
    fixture_digests: frozenset = field(default_factory=frozenset)
    fingerprint: str = ''
    prohibitedExtensions: tuple = PROHIBITED_EXTENSIONS
    prohibitedDirectories: tuple = PROHIBITED_DIRECTORIES
    maxFileBytes: int = FILE_POLICY_LIMITS['maxFileBytes']
    maxPathBytes: int = FILE_POLICY_LIMITS['maxPathBytes']

    def allows_email(self, text, start, end, email):
        address = email_key(email)
        if address in self.public_emails:
            return True
        if text[start - 1:start] != '<' or text[end:end + 1] != '>':
            return False
        prefix = text[max(0, start - 102):start - 1]
        return any(address == approved and prefix.endswith(name + ' ') and (
            len(prefix) == len(name) + 1 or prefix[-len(name) - 2] in '\r\n\t :([,;"')
                   for name, approved in self.contributor_identities)

    def scanner(self, rules=()):
        return Scanner((*rules, *self.rules), credentials=self.credentials, pii=self.pii,
                       allow_email=self.allows_email, trust_public_labels=not self.strict_public)

    def scans_media(self, kind):
        return self.images if kind == 'image' else self.documents

    def accepts(self, finding):
        if finding.origin == 'contextual' or finding.rule.startswith('custom.'):
            return True
        if finding.category == 'secret':
            return self.credentials
        if finding.category in ('pii', 'financial'):
            return self.pii
        return True


def resolve_policy(raw, scopes=(), *, background=False, text_model='', vision_model=''):
    config = parse_policies(raw)
    values = {'background': background, 'textModel': text_model, 'visionModel': vision_model}
    layers = [config.get('global', {})]
    for kind, identifier in zip(SCOPES, scopes):
        layers.append(next((entry for scope, entry in config.get(kind, {}).items() if digest(scope) == identifier), {}))
    repository = layers[-1] if len(layers) == 3 else {}
    public = config.get('public', {}) if repository.get('visibility') != 'private' else {}
    for layer in layers:
        values.update({key: layer[key] for key in (*SWITCHES, *MODELS, 'enforcement') if key in layer})
    values.update({key: public[key] for key in (*SWITCHES, *MODELS) if key in public})
    values['enforcement'] = max(values.get('enforcement', 'review'), public.get('enforcement', 'audit'),
                                key=ENFORCEMENT.index)
    layers.append(public)
    for key, default in zip(FILE_POLICY_LISTS, (PROHIBITED_EXTENSIONS, PROHIBITED_DIRECTORIES)):
        values[key] = tuple(sorted(set(default).union(
            entry.lower() for layer in layers for entry in layer.get(key, ()))))
    for key, default in FILE_POLICY_LIMITS.items():
        values[key] = min(layer.get(key, default) for layer in layers)
    emails = [email_key(value) for layer in layers for value in layer.get('publicEmails', ())]
    identities = [IDENTITY.fullmatch(value).groups() for layer in layers for value in layer.get('contributorIdentities', ())]
    patterns = [layer['customPatterns'] for layer in layers if 'customPatterns' in layer]
    fixtures = sorted(set(repository.get('syntheticFixtureDigests', ())))
    fingerprint_parts = [values, bool(public), emails, identities, patterns]
    if fixtures:
        fingerprint_parts.append(fixtures)
    fingerprint = digest(json.dumps(fingerprint_parts, sort_keys=True))
    return ScanPolicy(**values, strict_public=bool(public),
                      rules=tuple(rule for batch in patterns for rule in custom_rules(batch)),
                      public_emails=frozenset(emails),
                      contributor_identities=frozenset((name, email_key(address)) for name, address in identities),
                      fixture_digests=frozenset(entry.encode('ascii') for entry in fixtures),
                      fingerprint=fingerprint)


def configured_policy(scopes=(), **defaults):
    return resolve_policy(read_git_string(POLICY_KEY, '{}'), scopes, **defaults)
