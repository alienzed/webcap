"""One H3 sampling contract, checked against the workflow actually submitted to ComfyUI."""

LEGACY_TURBO_LORA_PREFIX = "minimax_h3_fl2v_turbo_"
CLASSIC_LORA_NAME = "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
PDMD_LORA_NAME = "minimax_h3_pdmd_4nfe_comfyui_v6.safetensors"
LIGHTX2V_LORA_NAME = "minimax_h3_fl2v_turbo_8step_v1.2_768p_pruned_avg_rank_24_bf16.safetensors"
PIKA_LORA_NAME = "pika_h3_flex_fl2va_v1_bf16.safetensors"
# Comfy-Org's original Pika H3 Flex FL2VA template uses these shifted
# sigmas (six LCM evaluations), not BasicScheduler at six steps.
PIKA_SIGMAS = (1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0)
TURBO_LORA_PREFIXES = (LEGACY_TURBO_LORA_PREFIX, "minimax_h3_pdmd_", "pika_h3_flex_")


def normalize_mode(value):
    mode = str(value or "classic").strip().lower()
    legacy = {"current": "turbo", "single": "turbo", "no_turbo": "quality"}
    mode = legacy.get(mode, mode)
    if mode not in ("turbo", "lightx2v", "classic", "quality", "pika"):
        raise ValueError("Unsupported H3 sampling mode: " + mode)
    return mode

def lora_basename(name):
    return str(name).replace(chr(92), "/").split("/")[-1].casefold()


def is_acceleration_lora(name):
    return lora_basename(name).startswith(TURBO_LORA_PREFIXES)


def sampling_steps(workflow):
    node = workflow["124"]
    if node.get("class_type") == "ManualSigmas":
        return len(str(node["inputs"]["sigmas"]).split(",")) - 1
    return int(node["inputs"]["steps"])


def submitted_sampling(workflow, mode, *, allow_legacy_test_clip=False, allow_legacy_turbo=False):
    """Validate the final graph, including candidate LoRAs, before sending it."""
    mode = normalize_mode(mode)
    try:
        scheduler = workflow["124"]["inputs"]
        power = workflow["138"]["inputs"]
        steps = sampling_steps(workflow)
        sampler_name = workflow["123"]["inputs"]["sampler_name"]
        if mode == "pika":
            if (
                workflow["124"].get("class_type") != "ManualSigmas"
                or tuple(float(value.strip()) for value in scheduler["sigmas"].split(",")) != PIKA_SIGMAS
                or workflow["125"]["inputs"]["sigmas"] != ["124", 0]
            ):
                raise ValueError("H3 Pika requires the reference ManualSigmas schedule.")
            if (
                workflow["146"].get("class_type") != "ImpactWildcardProcessor"
                or workflow["131"]["inputs"]["prompt"] != ["146", 0]
            ):
                raise ValueError("H3 Pika conditioning must use the wildcard processor output.")
            scheduler_name = "manual"
        else:
            scheduler_name = scheduler["scheduler"]
        conditioning_clip = workflow["131"]["inputs"]["clip"]
        clip_through_lora = conditioning_clip == ["138", 1]
        if not clip_through_lora and not (
            allow_legacy_test_clip and conditioning_clip == ["128", 0]
        ):
            raise ValueError("H3 conditioning bypasses the effective LoRA CLIP chain.")
        sources = []
        pika = workflow.get("164")
        if mode != "pika" and pika is not None:
            raise ValueError("H3 " + mode + " must not use the Pika adapter node.")
        if mode == "pika":
            if (
                pika is None
                or pika.get("class_type") != "LoraLoaderModelOnly"
                or pika["inputs"]["model"] != ["138", 0]
                or lora_basename(pika["inputs"]["lora_name"]) != PIKA_LORA_NAME
                or float(pika["inputs"]["strength_model"]) != 1.0
            ):
                raise ValueError("H3 Pika requires the model-only Flex FL2VA LoRA at strength 1.0 in the expected LoRA chain.")
        single = workflow.get("148")
        if single is not None:
            inputs = single["inputs"]
            sources.append({
                "name": str(inputs["lora_name"]),
                "strength": float(inputs["strength_model"]),
                "source": "LoraLoader",
            })
        for key, entry in power.items():
            if key.startswith("lora_") and isinstance(entry, dict) and entry.get("on") is True:
                sources.append({
                    "name": str(entry["lora"]),
                    "strength": float(entry["strength"]),
                    "source": "Power Lora Loader",
                })
        if mode == "pika":
            sources.append({
                "name": str(pika["inputs"]["lora_name"]),
                "strength": float(pika["inputs"]["strength_model"]),
                "source": "LoraLoaderModelOnly",
            })
        turbo = [
            item for item in sources
            if is_acceleration_lora(item["name"])
        ]
        turbo_name = lora_basename(turbo[0]["name"]) if len(turbo) == 1 else ""
        legacy_turbo = (
            mode == "turbo" and allow_legacy_turbo
            and turbo_name.startswith(LEGACY_TURBO_LORA_PREFIX)
            and turbo_name != LIGHTX2V_LORA_NAME
        )
        accelerated = mode != "quality"
        # Already-frozen test sessions keep their original, verified acceleration graph.
        legacy_lightx2v = (
            mode == "lightx2v" and allow_legacy_turbo
            and sampler_name == "euler" and "163" in workflow
        )
        spark_required = (mode == "turbo" and not legacy_turbo) or legacy_lightx2v
        patched_model = ["163", 0] if spark_required else (["164", 0] if mode == "pika" else ["138", 0])
        if mode != "pika" and scheduler["model"] != patched_model:
            raise ValueError("H3 scheduler is not connected to the effective model.")
        if workflow["126"]["inputs"]["model"] != patched_model:
            raise ValueError("H3 guider is not connected to the effective model.")
        if spark_required:
            spark = workflow.get("163") or {}
            spark_inputs = spark.get("inputs") or {}
            if (
                spark.get("class_type") != "BlockSparseAttention"
                or spark_inputs.get("model") != ["138", 0]
                or spark_inputs.get("selection") != "spark-attn"
            ):
                raise ValueError("H3 Turbo requires Spark Attention after the final LoRA chain.")
        elif "163" in workflow:
            raise ValueError("H3 " + mode + " must bypass Spark Attention.")
        expected_steps = 6 if mode == "pika" else (20 if mode == "quality" else (8 if legacy_turbo or mode in ("lightx2v", "classic") else 4))
        if steps != expected_steps:
            raise ValueError("H3 " + mode + " requires " + str(expected_steps) + " steps; got " + str(steps) + ".")
        expected_sampler = {"quality": "res_multistep", "lightx2v": "er_sde", "pika": "lcm"}.get(mode, "euler")
        if legacy_lightx2v:
            expected_sampler = "euler"
        expected_scheduler = "manual" if mode == "pika" else ("beta" if legacy_turbo or mode == "classic" else "simple")
        if sampler_name != expected_sampler:
            raise ValueError("H3 " + mode + " requires sampler " + expected_sampler + "; got " + str(sampler_name) + ".")
        if scheduler_name != expected_scheduler:
            raise ValueError("H3 " + mode + " requires scheduler " + expected_scheduler + "; got " + str(scheduler_name) + ".")
        if accelerated:
            if len(turbo) != 1 or turbo[0]["strength"] != 1.0:
                raise ValueError("H3 Turbo requires exactly one Turbo LoRA at strength 1.0.")
            if mode == "classic" and turbo_name != CLASSIC_LORA_NAME:
                raise ValueError("H3 Classic requires the original LightX2V v1.0 LoRA.")
            if mode == "lightx2v" and turbo_name != LIGHTX2V_LORA_NAME:
                raise ValueError("H3 LightX2V requires the pruned-compatible 8-step v1.2 LoRA.")
            if mode == "turbo" and not legacy_turbo and turbo_name != PDMD_LORA_NAME:
                raise ValueError("H3 Turbo requires the PDMD 4-step v6 LoRA.")
        elif turbo:
            raise ValueError("H3 Quality must not load a Turbo LoRA.")
        # Quality and the original Pika reference bypass attention patches.
        if mode in ("quality", "pika") and "161" in workflow:
            raise ValueError("H3 " + mode.title() + " must bypass Sage Attention.")
        base_model_source = ["161", 0] if accelerated and mode != "pika" else ["127", 0]
        expected_source = ["148", 0] if single is not None else base_model_source
        if power["model"] != expected_source:
            raise ValueError("H3 LoRA loader is not connected to the effective model.")
        if power["clip"] != (["148", 1] if single is not None else ["128", 0]):
            raise ValueError("H3 LoRA loader is not connected to the effective CLIP.")
        if single is not None and (
            single["inputs"]["model"] != base_model_source
            or single["inputs"]["clip"] != ["128", 0]
        ):
            raise ValueError("H3 standard LoRA node does not receive the expected model and CLIP.")
    except (KeyError, TypeError, OverflowError) as exc:
        raise ValueError("H3 submitted workflow has invalid sampling inputs.") from exc
    return {
        "mode": mode,
        "steps": steps,
        "sampler": sampler_name,
        "scheduler": scheduler_name,
        "turboEnabled": bool(turbo),
        "conditioningUsesLoraClip": clip_through_lora,
        "turboStrength": turbo[0]["strength"] if turbo else None,
        "loras": sources,
        **({"sigmas": list(PIKA_SIGMAS)} if mode == "pika" else {}),
    }
