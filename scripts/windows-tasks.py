"""Per-user, interactive Windows equivalents of the Sweetiebot login agents."""
import base64
from contextlib import contextmanager
import csv
from datetime import datetime, timedelta
import json
import ntpath
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as xml


def task_definition(sid, script, action, minutes):
    task = xml.Element("Task", version="1.2", xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task")
    triggers = xml.SubElement(task, "Triggers")
    periodic = xml.SubElement(triggers, "TimeTrigger")
    repeat = xml.SubElement(periodic, "Repetition")
    xml.SubElement(repeat, "Interval").text = f"PT{minutes}M"
    xml.SubElement(periodic, "StartBoundary").text = (datetime.now() + timedelta(minutes=1)).isoformat(timespec="seconds")
    xml.SubElement(xml.SubElement(triggers, "LogonTrigger"), "UserId").text = sid
    principal = xml.SubElement(xml.SubElement(task, "Principals"), "Principal", id="Account")
    xml.SubElement(principal, "UserId").text = sid
    xml.SubElement(principal, "LogonType").text = "InteractiveToken"
    xml.SubElement(principal, "RunLevel").text = "LeastPrivilege"
    settings = xml.SubElement(task, "Settings")
    xml.SubElement(settings, "MultipleInstancesPolicy").text = "IgnoreNew"
    xml.SubElement(settings, "DisallowStartIfOnBatteries").text = "false"
    xml.SubElement(settings, "StopIfGoingOnBatteries").text = "false"
    xml.SubElement(settings, "ExecutionTimeLimit").text = "PT0S"
    command = xml.SubElement(xml.SubElement(task, "Actions", Context="Account"), "Exec")
    executable = Path(sys.executable)
    windowless = executable.with_name("pythonw.exe")
    xml.SubElement(command, "Command").text = str(windowless if windowless.is_file() else executable)
    xml.SubElement(command, "Arguments").text = subprocess.list2cmdline(["-X", "utf8", str(script), action])
    xml.SubElement(command, "WorkingDirectory").text = str(Path.home())
    return xml.tostring(task, encoding="utf-16", xml_declaration=True)


def parse_task_query(output):
    # schtasks can write console-encoded text to a pipe while retaining the
    # task file's UTF-16 declaration. Parse decoded text in that case.
    if output.startswith((b"\xff\xfe", b"\xfe\xff")):
        return xml.fromstring(output)
    if output.startswith(b"<\x00"):
        return xml.fromstring(output.decode("utf-16-le"))
    if output.startswith(b"\x00<"):
        return xml.fromstring(output.decode("utf-16-be"))
    return xml.fromstring(output.decode("oem" if os.name == "nt" else "utf-8"))


def task_identity(label):
    system = Path(os.environ["SystemRoot"]) / "System32"
    account = subprocess.check_output([system / "whoami.exe", "/user", "/fo", "csv", "/nh"],
                                      timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
    sid = next(csv.reader([account.decode("ascii", errors="ignore").strip()]))[-1]
    if not re.fullmatch(r"S-1-[0-9-]+", sid):
        raise RuntimeError("Unable to identify the current Windows account.")
    task = str(system / "schtasks.exe")
    name = f"{label}-{sid}"
    options = dict(capture_output=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    return task, name, sid, options


def configure_task(label, script, action, minutes, *, enabled=True):
    task, name, sid, options = task_identity(label)
    current = subprocess.run([task, "/query", "/tn", name, "/xml"], **options)
    if not enabled:
        if current.returncode == 0:
            subprocess.run([task, "/delete", "/tn", name, "/f"], check=True, **options)
        return
    definition = task_definition(sid, script, action, minutes)
    if current.returncode == 0:
        existing = parse_task_query(current.stdout)
        desired = xml.fromstring(definition)
        fields = ("Command", "Arguments", "WorkingDirectory", "Interval", "UserId", "LogonType")
        if all(existing.findtext(f".//{{*}}{field}") == desired.findtext(f".//{{*}}{field}")
               for field in fields):
            return
    with tempfile.TemporaryDirectory() as temporary:
        source = Path(temporary) / "task.xml"
        source.write_bytes(definition)
        subprocess.run([task, "/create", "/tn", name, "/xml", str(source), "/f"], check=True, **options)

# Only count this account's workers whose script is an exact managed path.
# Never stop an arbitrary Python or Git process, or expose its command line.
WORKER_QUERY = r"""
$ErrorActionPreference = 'Stop'
$paths = @([Console]::In.ReadToEnd() | ConvertFrom-Json)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$count = 0
Get-CimInstance Win32_Process -Filter "Name LIKE 'python%.exe'" | ForEach-Object {
    $process = $_
    foreach ($path in $paths) {
        $escaped = [regex]::Escape([string]$path)
        $pattern = '(?:^|\s)(?:"' + $escaped + '"|' + $escaped + ')\s+--(?:resume|work|retry|retry-reviewed-push|approve-diff|dismiss-merged)(?=\s|$)'
        if ($process.CommandLine -match $pattern) {
            $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
            if ($owner.ReturnValue -ne 0) { throw 'Unable to verify a matching worker owner.' }
            if ($owner.Sid -eq $sid) { $count++ }
            break
        }
    }
}
[Console]::WriteLine($count)
"""


def background_worker_count(scripts):
    system = Path(os.environ["SystemRoot"]) / "System32"
    powershell = system / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    encoded = base64.b64encode(WORKER_QUERY.encode("utf-16-le")).decode("ascii")
    result = subprocess.run([str(powershell), "-NoProfile", "-NonInteractive",
                             "-EncodedCommand", encoded], check=True, capture_output=True,
                            input=json.dumps([str(Path(script).resolve()) for script in scripts]),
                            text=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
    count = int(result.stdout.strip())
    if count < 0:
        raise RuntimeError("Unable to verify Sweetiebot background worker state.")
    return count


@contextmanager
def quiesce_commit_worker(label, runtime, scripts, *, timeout=60, removing=False):
    """Pause the known scheduled task and wait for its detached workers to finish."""
    task, name, sid, options = task_identity(label)
    current = subprocess.run([task, "/query", "/tn", name, "/xml"], **options)
    paused = False
    completed = False
    try:
        if current.returncode == 0:
            existing = parse_task_query(current.stdout)
            desired_arguments = subprocess.list2cmdline(["-X", "utf8", str(runtime)])
            actual_arguments = existing.findtext(".//{*}Arguments", "")
            actions = existing.find(".//{*}Actions")
            command = ntpath.basename(existing.findtext(".//{*}Command", "")).lower()
            if (existing.findtext(".//{*}UserId") != sid
                    or actions is None or len(actions) != 1
                    or actions[0].tag.rsplit("}", 1)[-1] != "Exec"
                    or not re.fullmatch(r"python(?:w|[0-9.]*)?\.exe", command)
                    or actual_arguments.casefold() != (desired_arguments + " --resume").casefold()):
                raise RuntimeError("The scheduled Sweetiebot worker was customized; it was preserved.")
            if existing.findtext(".//{*}Settings/{*}Enabled", "true").lower() != "false":
                subprocess.run([task, "/change", "/tn", name, "/disable"], check=True, **options)
                paused = True
        deadline = time.monotonic() + timeout
        while background_worker_count(scripts):
            if time.monotonic() >= deadline:
                raise RuntimeError("Sweetiebot background work is still running. Close VS Code, let active work finish, and retry the update. Pending jobs were preserved.")
            time.sleep(0.25)
        yield
        completed = True
    finally:
        # Uninstall deletes the task itself on success; a failed update must
        # restore the original schedule, including on a worker wait timeout.
        if paused and not (removing and completed):
            subprocess.run([task, "/change", "/tn", name, "/enable"], check=True, **options)
