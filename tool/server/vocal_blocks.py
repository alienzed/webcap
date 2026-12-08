"""User-authored Vocal Blocks: an independent, durable local library."""
import json
import os
import tempfile
import threading
import uuid
import wave

from flask import jsonify, request, send_file
from . import config as app_config

_LOCK = threading.RLock()
_MAX_CONTENT = 30000

def _path():
    return app_config.output_root() / "voices" / "vocal_blocks.json"

def _load():
    path = _path()
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("blocks"), list):
        raise RuntimeError("Vocal Blocks library has an invalid format.")
    return data["blocks"]

def _save(blocks):
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=".vocal-blocks-", suffix=".tmp", delete=False) as stream:
            tmp = stream.name
            json.dump({"version": 1, "blocks": blocks}, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)

def _validated(payload):
    if not isinstance(payload, dict):
        raise ValueError("A Vocal Block must be an object.")
    title, description, transcript = (payload.get(key) for key in ("title", "description", "transcript"))
    if not all(isinstance(value, str) for value in (title, description, transcript)):
        raise ValueError("Name, voice description and sample dialogue are required.")
    title = title.strip()
    if not title or len(title) > 120 or not description.strip() or not transcript.strip() or max(len(description), len(transcript)) > _MAX_CONTENT:
        raise ValueError("Provide a name (1–120 characters), description and sample dialogue (up to 30000 characters each).")
    return {"title": title, "description": description, "transcript": transcript}

def _asset_path(block_id, asset_id):
    for value in (block_id, asset_id):
        if len(value) != 32 or any(c not in "0123456789abcdef" for c in value):
            raise ValueError("Invalid voice asset identifier.")
    return _path().parent / block_id / (asset_id + ".wav")


def register_routes(app):
    @app.route("/fs/vocal-blocks/<block_id>/reference", methods=["POST"])
    def vocal_reference_import(block_id):
        # Explicit import is also useful for testing casting before inference is installed.
        upload = request.files.get("audio")
        transcript = request.form.get("transcript", "")
        if upload is None or not transcript.strip() or len(transcript) > _MAX_CONTENT:
            return jsonify({"error": "A WAV reference and its exact transcript are required."}), 400
        with _LOCK:
            blocks = _load()
            item = next((b for b in blocks if b["id"] == block_id), None)
            if item is None:
                return jsonify({"error": "Voice not found."}), 404
            asset_id = uuid.uuid4().hex
            path = _asset_path(block_id, asset_id)
            path.parent.mkdir(parents=True, exist_ok=True)
            try:
                upload.save(path)
                with wave.open(str(path), "rb") as audio:
                    if not audio.getnframes() or not audio.getframerate():
                        raise ValueError("Empty WAV reference.")
                candidate = {"id": asset_id, "transcript": transcript, "source": "import"}
                item.setdefault("candidates", []).append(candidate)
                _save(blocks)
            except (wave.Error, EOFError, ValueError):
                path.unlink(missing_ok=True)
                return jsonify({"error": "Reference must be a valid PCM WAV file."}), 400
            except Exception:
                path.unlink(missing_ok=True)
                raise
            return jsonify({"block": item}), 201

    @app.route("/fs/vocal-blocks/<block_id>/reference/<asset_id>", methods=["GET", "PUT"])
    def vocal_reference(block_id, asset_id):
        with _LOCK:
            blocks = _load()
            item = next((b for b in blocks if b["id"] == block_id), None)
            candidate = next((c for c in (item or {}).get("candidates", []) if c["id"] == asset_id), None)
            if candidate is None:
                return jsonify({"error": "Reference not found."}), 404
            path = _asset_path(block_id, asset_id)
            if not path.is_file():
                return jsonify({"error": "Reference audio is missing."}), 404
            if request.method == "GET":
                return send_file(path, mimetype="audio/wav", conditional=True)
            item["selectedReferenceId"] = asset_id
            _save(blocks)
            return jsonify({"block": item})

    @app.route("/fs/vocal-blocks/<block_id>/generate", methods=["POST"])
    def vocal_generate(block_id):
        payload = request.get_json(silent=True) or {}
        with _LOCK:
            item = next((b for b in _load() if b["id"] == block_id), None)
            if item is None:
                return jsonify({"error": "Voice not found."}), 404
            mode = payload.get("mode")
            if mode not in ("design", "performance"):
                return jsonify({"error": "Invalid generation mode."}), 400
            if mode == "performance":
                if not item.get("selectedReferenceId") or not str(payload.get("text") or "").strip():
                    return jsonify({"error": "Select a reference and enter dialogue first."}), 400
            return jsonify({"error": "Voice inference is not configured: validated ComfyUI API workflow and output mapping required."}), 503

    @app.route("/fs/vocal-blocks", methods=["GET", "POST"])
    def vocal_blocks_collection():
        try:
            with _LOCK:
                blocks = _load()
                if request.method == "GET":
                    return jsonify({"blocks": blocks})
                data = _validated(request.get_json(silent=True))
                item = dict(data, id=uuid.uuid4().hex)
                blocks.append(item)
                _save(blocks)
                return jsonify({"block": item}), 201
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        except Exception:
            app.logger.exception("Vocal Blocks collection failed")
            return jsonify({"error": "Vocal Blocks operation failed; check server logs."}), 500

    @app.route("/fs/vocal-blocks/<block_id>", methods=["PUT", "DELETE"])
    def vocal_blocks_item(block_id):
        try:
            payload = request.get_json(silent=True)
            if request.method == "PUT" and not isinstance(payload, dict):
                raise ValueError("Vocal Block data is required.")
            with _LOCK:
                blocks = _load()
                item = next((b for b in blocks if b.get("id") == block_id), None)
                if item is None:
                    return jsonify({"error": "Vocal Block not found."}), 404
                if request.method == "DELETE":
                    blocks.remove(item)
                    _save(blocks)
                    return jsonify({"ok": True})
                data = _validated(payload)
                updated = dict(item, **data)
                blocks[blocks.index(item)] = updated
                _save(blocks)
                return jsonify({"block": updated})
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        except Exception:
            app.logger.exception("Vocal Blocks update failed")
            return jsonify({"error": "Vocal Blocks operation failed; check server logs."}), 500
