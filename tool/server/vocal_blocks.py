"""User-authored Vocal Blocks: an independent, durable local library."""
import json
import os
import tempfile
import threading
import uuid

from flask import jsonify, request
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

def register_routes(app):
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
