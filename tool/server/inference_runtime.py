import json
import re
import logging
import shutil
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path, PureWindowsPath

from . import config as app_config
from .execution_queue import get_job as execution_get_job, update_job as execution_update_job


COMFY_BASE_URL = "http://127.0.0.1:8188"
GENERATION_TIMEOUT_SECONDS = 45 * 60
COMFY_JOB_MISSING_GRACE_SECONDS = 10


class ComfyHttpError(RuntimeError):
    def __init__(self, status, detail):
        self.status = int(status)
        super().__init__("ComfyUI request failed (HTTP " + str(self.status) + "): " + str(detail or ""))
PROVIDER_STATE_VERSION = 1
PROVIDER_STATE_FILE = "providers.json"
_logger = logging.getLogger(__name__)


class InferenceStopped(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def _windows_curl_path():
    is_wsl = bool(os.environ.get("WSL_INTEROP") or os.environ.get("WSL_DISTRO_NAME"))
    if not is_wsl:
        try:
            is_wsl = "microsoft" in Path("/proc/sys/kernel/osrelease").read_text(encoding="utf-8").lower()
        except OSError:
            is_wsl = False
    candidate = Path("/mnt/c/Windows/System32/curl.exe")
    return str(candidate) if is_wsl and candidate.is_file() else None


def _windows_curl_request(curl_path, url, method="GET", payload=None, timeout=10):
    command = [
        curl_path,
        "--silent",
        "--show-error",
        "--fail-with-body",
        "--max-time",
        str(timeout),
        "--request",
        method,
    ]
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        command.extend(["--header", "Content-Type: application/json", "--data-binary", "@-"])
    command.append(url)
    try:
        result = subprocess.run(
            command,
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout + 3,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise TimeoutError("Timed out contacting ComfyUI.") from exc
    if result.returncode != 0:
        stdout_detail = result.stdout.decode("utf-8", errors="replace").strip()
        stderr_detail = result.stderr.decode("utf-8", errors="replace").strip()
        status_match = re.search(r"returned error:\s*(\d{3})", stderr_detail)
        detail = stdout_detail or stderr_detail
        if status_match:
            raise ComfyHttpError(int(status_match.group(1)), detail)
        if result.returncode == 7:
            raise ConnectionError("Could not connect to ComfyUI.")
        if result.returncode == 28:
            raise TimeoutError("Timed out contacting ComfyUI.")
        raise RuntimeError("ComfyUI request failed: " + detail)
    return result.stdout


def _read_json_response(url, method="GET", payload=None, timeout=10):
    curl_path = _windows_curl_path()
    if curl_path:
        body = _windows_curl_request(curl_path, url, method=method, payload=payload, timeout=timeout)
    else:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json"} if payload is not None else {}
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read()
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace").strip()
            raise ComfyHttpError(exc.code, detail or str(exc)) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ConnectionError("Could not connect to ComfyUI.") from exc
    if not body:
        return {}
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("ComfyUI returned invalid JSON.") from exc


def _read_bytes(url, timeout=60):
    curl_path = _windows_curl_path()
    if curl_path:
        return _windows_curl_request(curl_path, url, timeout=timeout)
    request = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read()
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RuntimeError("Could not retrieve the generated ComfyUI output.") from exc


def system_stats():
    return _read_json_response(COMFY_BASE_URL + "/system_stats", timeout=3)


def _normalize_name(value):
    return "/".join(
        segment
        for segment in str(value or "").replace("\\", "/").split("/")
        if segment
    ).casefold()


def available_names(node_type, input_name, label):
    payload = _read_json_response(
        COMFY_BASE_URL + "/object_info/" + urllib.parse.quote(str(node_type), safe=""),
        timeout=5,
    )
    node = payload.get(node_type) if isinstance(payload, dict) else None
    inputs = node.get("input") if isinstance(node, dict) and isinstance(node.get("input"), dict) else {}
    required = inputs.get("required") if isinstance(inputs.get("required"), dict) else {}
    optional = inputs.get("optional") if isinstance(inputs.get("optional"), dict) else {}
    spec = required.get(input_name)
    if spec is None:
        spec = optional.get(input_name)
    choices = spec[0] if isinstance(spec, (list, tuple)) and spec else None
    # V3 Combo inputs expose ["COMBO", {"options": [...]}]; V1 uses [[...], ...].
    if choices == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
        choices = spec[1].get("options")
    if not isinstance(choices, (list, tuple)):
        raise RuntimeError(f"ComfyUI did not expose available {label} names for {node_type}.{input_name}.")
    names = [str(name) for name in choices if str(name).strip()]
    if not names:
        raise RuntimeError("ComfyUI reports no " + label + " files available to " + str(node_type) + ".")
    return names



def lora_embedded_profile(name):
    """Read portable WebCap guidance from the selected ComfyUI asset itself.

    The exact available LoRA name is resolved before requesting metadata; no
    filename-based association with an unrelated local checkpoint is made.
    """
    selected = resolve_name(name, available_names("LoraLoader", "lora_name", "LoRA"), "LoRA")
    url = COMFY_BASE_URL + "/view_metadata/loras?filename=" + urllib.parse.quote(selected, safe="")
    try:
        metadata = _read_json_response(url, timeout=5)
    except ComfyHttpError as exc:
        if exc.status == 404:  # The model may have no safetensors header metadata.
            return {"name": selected, "modelProfile": None}
        raise
    if not isinstance(metadata, dict):
        raise ValueError("ComfyUI LoRA metadata must be an object.")
    raw = metadata.get("webcap.profile")
    if not raw:
        return {"name": selected, "modelProfile": None}
    if not isinstance(raw, str):
        raise ValueError("Embedded WebCap profile must be serialized JSON text.")
    profile = json.loads(raw)
    if not isinstance(profile, dict):
        raise ValueError("Embedded WebCap profile must be an object.")
    from .model_epoch_profile import validate_enrichment
    enrichment = validate_enrichment(profile.get("enrichment"))
    return {"name": selected, "modelProfile": {
        "schemaVersion": 1, "enrichment": enrichment,
    }}


def resolve_name(configured_name, available, label):
    configured = str(configured_name or "").strip()
    normalized = _normalize_name(configured)
    records = [
        (name, _normalize_name(name), Path(str(name).replace("\\", "/")).name.casefold())
        for name in available
    ]
    # A path selected from ComfyUI's own list is authoritative, even when
    # another folder contains a LoRA with the same basename.
    exact_matches = [name for name, candidate, _ in records if candidate == normalized]
    if exact_matches:
        return exact_matches[0]
    suffix_matches = [
        name for name, available_normalized, _ in records
        if normalized.endswith("/" + available_normalized)
    ]
    if len(suffix_matches) == 1:
        return suffix_matches[0]
    basename = Path(configured.replace("\\", "/")).name.casefold()
    basename_matches = [name for name, _, record_basename in records if record_basename == basename]
    if len(basename_matches) == 1:
        return basename_matches[0]
    display_name = Path(configured.replace("\\", "/")).name or configured
    if not basename_matches:
        raise RuntimeError("ComfyUI cannot see " + label + ": " + display_name)
    raise RuntimeError("ComfyUI " + label + " name is ambiguous: " + display_name)


def resolve_wildcard_prompt(prompt, seed):
    response = _read_json_response(
        COMFY_BASE_URL + "/impact/wildcards",
        method="POST",
        payload={"text": str(prompt or ""), "seed": int(seed)},
        timeout=10,
    )
    resolved = str(response.get("text") or "").strip() if isinstance(response, dict) else ""
    if not resolved:
        raise RuntimeError("Impact Pack did not return a resolved prompt.")
    return resolved


def _progress_client_id(prompt_id):
    return "webcap-" + str(prompt_id or "").strip()


def _submit_workflow(workflow, prompt_id):
    prompt_id = str(prompt_id or "").strip()
    if not prompt_id:
        raise ValueError("ComfyUI provider job ID is required.")
    response = _read_json_response(
        COMFY_BASE_URL + "/prompt",
        method="POST",
        payload={
            "prompt": workflow,
            "prompt_id": prompt_id,
            "client_id": _progress_client_id(prompt_id),
        },
    )
    returned_id = str(response.get("prompt_id") or "").strip() if isinstance(response, dict) else ""
    if returned_id != prompt_id:
        raise RuntimeError(
            "ComfyUI did not accept the requested inference job ID. Response: "
            + json.dumps(response, ensure_ascii=False)
        )
    return prompt_id


def queue_workflow(workflow):
    return _submit_workflow(workflow, str(uuid.uuid4()))


def queue_managed_workflow(execution_job_id, workflow):
    execution_job_id = str(execution_job_id or "").strip()
    if not execution_job_id:
        raise ValueError("WebCap inference job ID is required.")
    prompt_id = str(uuid.uuid4())
    execution_update_job(
        execution_job_id,
        details={"providerJobId": prompt_id, "providerStatus": "submitting"},
    )
    _submit_workflow(workflow, prompt_id)
    execution_update_job(execution_job_id, details={"providerStatus": "pending"})
    return prompt_id


def read_job(prompt_id):
    url = COMFY_BASE_URL + "/api/jobs/" + urllib.parse.quote(str(prompt_id or ""), safe="")
    try:
        payload = _read_json_response(url)
    except ComfyHttpError as exc:
        if exc.status == 404:
            return None
        raise
    if not isinstance(payload, dict):
        raise RuntimeError("ComfyUI returned invalid inference job status.")
    return payload


def queue_snapshot():
    payload = _read_json_response(COMFY_BASE_URL + "/queue", timeout=3)
    if not isinstance(payload, dict):
        raise RuntimeError("ComfyUI returned invalid queue state.")
    running = payload.get("queue_running")
    pending = payload.get("queue_pending")
    if not isinstance(running, list) or not isinstance(pending, list):
        raise RuntimeError("ComfyUI returned invalid queue state.")
    return {"running": running, "pending": pending}


def webcap_queue_job_ids(snapshot=None):
    snapshot = queue_snapshot() if snapshot is None else snapshot
    found = []
    for item in list(snapshot.get("running") or []) + list(snapshot.get("pending") or []):
        if not isinstance(item, (list, tuple)) or len(item) < 4:
            raise RuntimeError("ComfyUI returned an invalid queue item.")
        prompt_id = str(item[1] or "").strip()
        extra_data = item[3] if isinstance(item[3], dict) else {}
        if prompt_id and str(extra_data.get("client_id") or "") == _progress_client_id(prompt_id):
            found.append(prompt_id)
    return found


def free_cached_models():
    _read_json_response(
        COMFY_BASE_URL + "/free",
        method="POST",
        payload={"unload_models": True, "free_memory": True},
        timeout=5,
    )


def _progress_socket_url(prompt_id):
    parsed = urllib.parse.urlsplit(COMFY_BASE_URL)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    query = urllib.parse.urlencode({"clientId": _progress_client_id(prompt_id)})
    return urllib.parse.urlunsplit((scheme, parsed.netloc, "/ws", query, ""))


def _open_progress_socket(prompt_id):
    try:
        import websocket
        sock = websocket.create_connection(_progress_socket_url(prompt_id), timeout=1)
        sock.settimeout(0.01)
        return sock
    except Exception:
        _logger.debug("ComfyUI progress WebSocket is unavailable; continuing without live progress.", exc_info=True)
        return None


def _progress_from_message(message, prompt_id):
    if not isinstance(message, str):
        return {}
    try:
        payload = json.loads(message)
    except json.JSONDecodeError:
        return {}
    if not isinstance(payload, dict):
        return {}

    event_type = str(payload.get("type") or "")
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    if str(data.get("prompt_id") or "") != str(prompt_id or ""):
        return {}

    if event_type == "progress":
        node = str(data.get("node") or "").strip()
        value = data.get("value")
        maximum = data.get("max")
    elif event_type == "progress_state":
        nodes = data.get("nodes") if isinstance(data.get("nodes"), dict) else {}
        running = [
            node
            for node in nodes.values()
            if isinstance(node, dict) and str(node.get("state") or "").lower() == "running"
        ]
        if not running:
            return {}
        current = running[-1]
        node = str(current.get("display_node_id") or current.get("node_id") or "").strip()
        value = current.get("value")
        maximum = current.get("max")
    else:
        return {}

    try:
        value = float(value)
        maximum = float(maximum)
    except (TypeError, ValueError):
        return {}
    if maximum <= 0 or value < 0:
        return {}

    progress = {
        "value": value,
        "max": maximum,
        "percent": round(max(0.0, min(100.0, (value / maximum) * 100.0)), 1),
    }
    if value.is_integer():
        progress["step"] = int(value)
    if maximum.is_integer():
        progress["steps"] = int(maximum)
    if node:
        progress["node"] = node
    return progress


def _drain_progress_socket(sock, prompt_id):
    if sock is None:
        return {}
    import websocket
    latest = {}
    while True:
        try:
            message = sock.recv()
        except websocket.WebSocketTimeoutException:
            break
        except Exception:
            raise
        progress = _progress_from_message(message, prompt_id)
        if progress:
            latest = progress
    return latest


def cancel_job(prompt_id):
    job_id = str(prompt_id or "").strip()
    if not job_id:
        return False
    response = _read_json_response(
        COMFY_BASE_URL + "/api/jobs/" + urllib.parse.quote(job_id, safe="") + "/cancel",
        method="POST",
        timeout=5,
    )
    return bool(response.get("cancelled")) if isinstance(response, dict) else False


def cancel_job_and_wait_status(prompt_id, timeout=10):
    """Cancel provider work and return the confirmed terminal provider state.

    An empty string means the provider did not reach a confirmed terminal
    state before the timeout. "missing" is terminal for WebCap purposes: the
    provider no longer has that job.
    """
    job_id = str(prompt_id or "").strip()
    if not job_id:
        return "missing"
    try:
        cancel_job(job_id)
    except Exception:
        job = read_job(job_id)
        if job is None:
            return "missing"
        status = str(job.get("status") or "").strip().lower()
        if status in {"completed", "failed", "cancelled"}:
            return status
        raise

    deadline = time.monotonic() + max(0.0, float(timeout or 0))
    while True:
        job = read_job(job_id)
        if job is None:
            return "missing"
        status = str(job.get("status") or "").strip().lower()
        if status in {"completed", "failed", "cancelled"}:
            return status
        if time.monotonic() >= deadline:
            return ""
        time.sleep(0.5)


def cancel_job_and_wait(prompt_id, timeout=10):
    return bool(cancel_job_and_wait_status(prompt_id, timeout=timeout))


def _format_error(job):
    error = job.get("execution_error") if isinstance(job, dict) and isinstance(job.get("execution_error"), dict) else {}
    kind = str(error.get("exception_type") or "").strip()
    message = str(error.get("exception_message") or "").strip()
    if not message and isinstance(job.get("error"), str):
        message = job["error"].strip()
    node_id = str(error.get("node_id") or "").strip()
    node_type = str(error.get("node_type") or "").strip()
    detail = message or "ComfyUI reported an execution error."
    if kind and not detail.startswith(kind + ":"):
        detail = kind + ": " + detail
    node = " / ".join(value for value in (node_id, node_type) if value)
    if node:
        detail += " (" + node + ")"

    # The job-status API supplies the same traceback that ComfyUI logs.
    # Preserve it in the queue pause reason and global Console diagnostics.
    traceback_lines = error.get("traceback")
    if isinstance(traceback_lines, list):
        traceback_text = "\n".join(str(line).rstrip("\n") for line in traceback_lines).strip()
    elif isinstance(traceback_lines, str):
        traceback_text = traceback_lines.strip()
    else:
        traceback_text = ""
    return detail + ("\n\n" + traceback_text if traceback_text else "")


def wait_for_output(prompt_id, execution_job_id, find_output_ref):
    deadline = time.monotonic() + GENERATION_TIMEOUT_SECONDS
    missing_since = None
    progress_socket = _open_progress_socket(prompt_id)
    try:
        while True:
            if time.monotonic() >= deadline:
                raise RuntimeError("Timed out waiting for ComfyUI inference to finish.")

            queue_job = execution_get_job(execution_job_id)
            requested_action = str(queue_job.get("requestedAction") or "")
            if requested_action in ("stop", "cancel", "backlog"):
                provider_status = cancel_job_and_wait_status(prompt_id)
                if not provider_status:
                    raise RuntimeError(
                        "ComfyUI did not confirm inference cancellation; the Generation Queue must remain paused."
                    )
                execution_update_job(
                    execution_job_id,
                    details={"providerStatus": provider_status},
                )
                status = "cancelled" if requested_action == "cancel" else "stopped"
                raise InferenceStopped(status, "Inference " + status + ".")

            if progress_socket is not None:
                try:
                    progress = _drain_progress_socket(progress_socket, prompt_id)
                except Exception:
                    _logger.debug(
                        "ComfyUI progress WebSocket closed; continuing with status polling.",
                        exc_info=True,
                    )
                    try:
                        progress_socket.close()
                    except Exception:
                        pass
                    progress_socket = None
                    progress = {}
                if progress:
                    execution_update_job(
                        execution_job_id,
                        details={"providerProgress": progress},
                    )

            job = read_job(prompt_id)
            if job is None:
                if missing_since is None:
                    missing_since = time.monotonic()
                if time.monotonic() - missing_since >= COMFY_JOB_MISSING_GRACE_SECONDS:
                    raise RuntimeError("ComfyUI lost inference job " + prompt_id + "; ComfyUI may have restarted.")
                time.sleep(2)
                continue

            missing_since = None
            status = str(job.get("status") or "").strip().lower()
            execution_update_job(execution_job_id, details={"providerStatus": status})
            if status in ("pending", "in_progress"):
                time.sleep(2)
                continue
            if status == "failed":
                raise RuntimeError(_format_error(job))
            if status == "cancelled":
                raise InferenceStopped("cancelled", "ComfyUI cancelled this inference.")
            if status == "completed":
                output = find_output_ref(job.get("outputs") or {})
                if not output:
                    raise RuntimeError("ComfyUI completed inference without a supported output.")
                return output
            raise RuntimeError("ComfyUI returned unknown inference status: " + (status or "empty") + ".")
    finally:
        if progress_socket is not None:
            try:
                progress_socket.close()
            except Exception:
                pass

def download_output(output_ref):
    query = urllib.parse.urlencode({
        "filename": output_ref["filename"],
        "subfolder": output_ref.get("subfolder") or "",
        "type": output_ref.get("type") or "output",
    })
    return _read_bytes(COMFY_BASE_URL + "/view?" + query)


def _provider_state_path():
    return app_config.app_state_root() / PROVIDER_STATE_FILE


def _read_provider_state():
    path = _provider_state_path()
    if path.parent.is_symlink() or not path.is_file() or path.is_symlink():
        return {"version": PROVIDER_STATE_VERSION, "providers": {}}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"version": PROVIDER_STATE_VERSION, "providers": {}}
    if not isinstance(payload, dict) or payload.get("version") != PROVIDER_STATE_VERSION:
        return {"version": PROVIDER_STATE_VERSION, "providers": {}}
    providers = payload.get("providers")
    if not isinstance(providers, dict):
        payload["providers"] = {}
    return payload


def _write_provider_state(root):
    path = _provider_state_path()
    state_root = path.parent
    if state_root.is_symlink():
        raise OSError("Refusing to write provider state through a symlinked app-data state root.")
    state_root.mkdir(parents=True, exist_ok=True)
    payload = _read_provider_state()
    providers = dict(payload.get("providers") or {})
    providers["comfyui"] = {
        "root": str(Path(root).resolve()),
        "learnedAt": time.time(),
    }
    payload = {
        "version": PROVIDER_STATE_VERSION,
        "providers": providers,
    }
    fd, temp_name = tempfile.mkstemp(
        prefix=PROVIDER_STATE_FILE + ".",
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def _remember_provider_root(output_path):
    path = Path(output_path).resolve()
    output_root = None
    relative = None
    for parent in (path.parent,) + tuple(path.parents):
        if parent.name.lower() != "output":
            continue
        candidate_root = parent.resolve()
        try:
            candidate_relative = path.relative_to(candidate_root)
        except ValueError:
            continue
        output_root = candidate_root
        relative = candidate_relative
        break
    if output_root is None or relative is None or not relative.parts:
        return
    if relative.parts[0] not in {"webcap-generate", "webcap-storyboard", "webcap-tests"}:
        return
    provider_root = output_root.parent
    if provider_root == output_root or provider_root.is_symlink():
        return
    try:
        _write_provider_state(provider_root)
    except OSError:
        _logger.warning("Could not persist the discovered ComfyUI provider root.", exc_info=True)


def known_provider_root():
    payload = _read_provider_state()
    providers = payload.get("providers") if isinstance(payload.get("providers"), dict) else {}
    provider = providers.get("comfyui") if isinstance(providers.get("comfyui"), dict) else {}
    raw_root = str(provider.get("root") or "").strip()
    if not raw_root:
        return None
    root = Path(raw_root)
    if root.is_symlink() or not root.is_dir():
        return None
    output_root = root / "output"
    if output_root.is_symlink() or not output_root.is_dir():
        return None
    return root.resolve()


def local_saved_output_path(output_ref):
    if not isinstance(output_ref, dict):
        return None
    raw_path = str(output_ref.get("fullpath") or "").strip()
    if not raw_path:
        return None

    direct = Path(raw_path)
    if direct.is_file():
        _remember_provider_root(direct)
        return direct

    windows_path = PureWindowsPath(raw_path)
    drive = str(windows_path.drive or "").rstrip(":")
    if len(drive) == 1 and drive.isalpha():
        parts = windows_path.parts[1:]
        candidate = Path("/mnt") / drive.lower()
        for part in parts:
            candidate = candidate / part
        if candidate.is_file():
            _remember_provider_root(candidate)
            return candidate
    return None


def cleanup_uploaded_inputs(uploaded_values, output_ref, owned_prefix=""):
    output_path = local_saved_output_path(output_ref)
    if output_path is None:
        return 0

    output_root = None
    for parent in (output_path.parent,) + tuple(output_path.parents):
        if parent.name.lower() == "output":
            output_root = parent
            break
    if output_root is None:
        return 0

    input_root = (output_root.parent / "input").resolve()
    if not input_root.is_dir():
        return 0

    prefix = str(owned_prefix or "").replace("\\", "/").strip("/")
    removed = 0
    for raw_value in uploaded_values or []:
        value = str(raw_value or "").replace("\\", "/").strip("/")
        if not value:
            continue
        relative = Path(value)
        if relative.is_absolute() or ".." in relative.parts:
            continue
        if prefix and value != prefix and not value.startswith(prefix + "/"):
            continue
        candidate = (input_root / relative).resolve()
        if candidate != input_root and input_root not in candidate.parents:
            continue
        if not candidate.is_file():
            continue
        candidate.unlink()
        removed += 1

        parent = candidate.parent
        while parent != input_root and input_root in parent.parents:
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent
    return removed


def _owned_provider_job_root(output_path):
    """Return exact WebCap-owned provider job roots inferred from a saved output path."""
    path = Path(output_path).resolve()
    output_root = None
    for parent in (path.parent,) + tuple(path.parents):
        if parent.name.lower() == "output":
            output_root = parent.resolve()
            break
    if output_root is None:
        return None

    try:
        relative = path.relative_to(output_root)
    except ValueError:
        return None
    parts = relative.parts
    if len(parts) >= 3 and parts[0] == "webcap-generate":
        owned_parts = parts[:2]
    elif len(parts) >= 5 and parts[0] == "webcap-storyboard":
        owned_parts = parts[:4]
    else:
        return None

    output_job_root = output_root.joinpath(*owned_parts).resolve()
    if output_job_root == output_root or output_root not in output_job_root.parents:
        return None
    input_root = (output_root.parent / "input").resolve()
    input_job_root = input_root.joinpath(*owned_parts).resolve()
    if input_job_root == input_root or input_root not in input_job_root.parents:
        return None
    return output_root, output_job_root, input_root, input_job_root


def _remove_owned_tree(path, root):
    path = Path(path)
    root = Path(root).resolve()
    if not path.exists():
        return False
    if path.is_symlink():
        raise RuntimeError("Refusing to clean a symlinked ComfyUI WebCap directory.")
    resolved = path.resolve()
    if resolved == root or root not in resolved.parents:
        raise RuntimeError("Refusing to clean a ComfyUI directory outside the owned root.")
    shutil.rmtree(resolved)
    parent = resolved.parent
    while parent != root and root in parent.parents:
        try:
            parent.rmdir()
        except OSError:
            break
        parent = parent.parent
    return True


def cleanup_saved_output(output_ref):
    if not isinstance(output_ref, dict) or str(output_ref.get("type") or "output") != "output":
        return False
    path = local_saved_output_path(output_ref)
    if path is None:
        return False

    owned = _owned_provider_job_root(path)
    path.unlink()

    if owned is not None:
        output_root, output_job_root, input_root, input_job_root = owned
        if output_job_root.exists():
            try:
                output_job_root.rmdir()
            except OSError:
                pass
        if input_job_root.exists():
            _remove_owned_tree(input_job_root, input_root)

        parent = output_job_root.parent
        while parent != output_root and output_root in parent.parents:
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent
    return True


def upload_image(image_path, subfolder, filename=None):
    path = Path(image_path)
    if not path.is_file():
        raise FileNotFoundError("Inference reference image does not exist: " + str(path))

    upload_name = str(filename or path.name)
    boundary = "----WebCapInference" + uuid.uuid4().hex
    crlf = "\r\n"
    parts = []

    def field(name, value):
        parts.append(("--" + boundary + crlf).encode("utf-8"))
        parts.append(('Content-Disposition: form-data; name="' + name + '"' + crlf + crlf).encode("utf-8"))
        parts.append(str(value).encode("utf-8"))
        parts.append(crlf.encode("utf-8"))

    parts.append(("--" + boundary + crlf).encode("utf-8"))
    parts.append((
        'Content-Disposition: form-data; name="image"; filename="' + upload_name.replace('"', "") + '"' + crlf
        + "Content-Type: application/octet-stream" + crlf + crlf
    ).encode("utf-8"))
    parts.append(path.read_bytes())
    parts.append(crlf.encode("utf-8"))
    field("overwrite", "true")
    field("type", "input")
    field("subfolder", subfolder)
    parts.append(("--" + boundary + "--" + crlf).encode("utf-8"))
    body = b"".join(parts)
    content_type = "multipart/form-data; boundary=" + boundary

    curl_path = _windows_curl_path()
    if curl_path:
        command = [
            curl_path,
            "--silent",
            "--show-error",
            "--fail-with-body",
            "--max-time",
            "60",
            "--request",
            "POST",
            "--header",
            "Content-Type: " + content_type,
            "--data-binary",
            "@-",
            COMFY_BASE_URL + "/upload/image",
        ]
        try:
            result = subprocess.run(
                command,
                input=body,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=65,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RuntimeError("Could not upload inference reference image to ComfyUI.") from exc
        if result.returncode != 0:
            detail = (
                result.stdout.decode("utf-8", errors="replace").strip()
                or result.stderr.decode("utf-8", errors="replace").strip()
            )
            raise RuntimeError("ComfyUI reference upload failed: " + (detail or "curl.exe failed."))
        response_body = result.stdout
    else:
        request = urllib.request.Request(
            COMFY_BASE_URL + "/upload/image",
            data=body,
            headers={"Content-Type": content_type},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                response_body = response.read()
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
            raise RuntimeError("Could not upload inference reference image to ComfyUI.") from exc

    try:
        payload = json.loads(response_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("ComfyUI returned invalid reference-upload JSON.") from exc
    name = str(payload.get("name") or "").strip() if isinstance(payload, dict) else ""
    returned_subfolder = str(payload.get("subfolder") or "").strip() if isinstance(payload, dict) else ""
    if not name:
        raise RuntimeError("ComfyUI did not return the uploaded reference image name.")
    return (returned_subfolder.rstrip("/\\") + "/" + name) if returned_subfolder else name
