"""Per-user, interactive Windows equivalents of the Sweetiebot login agents."""
import csv
from datetime import datetime, timedelta
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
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


def configure_task(label, script, action, minutes, *, enabled=True):
    system = Path(os.environ["SystemRoot"]) / "System32"
    account = subprocess.check_output([system / "whoami.exe", "/user", "/fo", "csv", "/nh"],
                                      timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
    sid = next(csv.reader([account.decode("ascii", errors="ignore").strip()]))[-1]
    if not re.fullmatch(r"S-1-[0-9-]+", sid):
        raise RuntimeError("Unable to identify the current Windows account.")
    task = str(system / "schtasks.exe")
    name = f"{label}-{sid}"
    options = dict(capture_output=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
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
