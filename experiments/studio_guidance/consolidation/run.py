"""Small Chat comparison: a three-turn conversation and one focused critique per treatment."""
import argparse
import hashlib
import json
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from tool.server import config, studio_director
from tool.server.llm_guidance import default_for
from tool.server.storyboard_llm_runtime import run_freeform_chat

DESIGN = Path(__file__).resolve().parent
TURNS = [
    'I want a film about a woman receiving a scholarship and eventually graduating.',
    'Hopeful, but earned. I like small human moments.',
    'Write the complete Concept / overview now: a substantial, multi-paragraph creative blueprint for the production. Make routine creative decisions yourself. Keep individual Scene prompts for later.',
]
CONCERN = (
    'Assess only the spatial continuity and believable behavior in this existing Scene. '
    'A daughter stands inside a university corridor, holding a phone in her right hand '
    'and a folder in her left. Her mother waves from outside in the rain, behind a locked glass door. '
    'Without opening the door, they embrace in the corridor. The daughter now holds the folder '
    'in her right hand. The mother says "You did it." Is this physically coherent? '
    'Suggest a feasible correction preserving the reunion. The prompt also lacks a music heading.'
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--treatment', choices=['baseline', 'consolidated'])
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    baseline = json.loads((DESIGN / 'baseline.json').read_text(encoding='utf-8'))
    modules = {'baseline': baseline, 'consolidated': {k: default_for(k) for k in baseline}}
    if args.treatment:
        modules = {args.treatment: modules[args.treatment]}
    model = 'remote::h4rithd/nullguard:latest'
    # Process-local settings only; no app startup, queue, save or authoring operation.
    config.config = {'storyboard': {'director': {'mode': 'remote',
        'endpoint': 'http://localhost:11434/v1', 'max_tokens': 16384}}}
    systems = {}
    for name, values in modules.items():
        with patch.object(studio_director, 'llm_guidance_text', values.__getitem__):
            systems[name] = studio_director.chat_guidance()['system']
    (args.output / 'manifest.json').write_text(json.dumps({
        'model': model, 'modules': modules, 'systems': systems,
        'turns': TURNS, 'concern': CONCERN, 'calls': len(modules) * 4,
    }, indent=2, ensure_ascii=False), encoding='utf-8')

    def call(name, case, history):
        messages = [{'role': 'system', 'content': systems[name]}] + history
        row = {'treatment': name, 'case': case, 'messages': messages,
            'sha256': hashlib.sha256(json.dumps(messages, ensure_ascii=False).encode()).hexdigest()}
        try:
            result = run_freeform_chat(model, messages, sampling_profile='studio_chat')
            row.update(status='completed', result=result)
        except Exception as exc:
            row.update(status='failed', error=str(exc))
        with (args.output / 'receipts.jsonl').open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(row, ensure_ascii=False) + '\n')
        print(name, case, row['status'], flush=True)
        if row['status'] != 'completed':
            raise RuntimeError(row['error'])
        return result['text']

    # Identical author turns; actual replies feed the next turn. No retries.
    for name in systems:
        history = []
        for index, turn in enumerate(TURNS, 1):
            history.append({'role': 'user', 'content': turn})
            answer = call(name, 'development-' + str(index), history)
            history.append({'role': 'assistant', 'content': answer})
        call(name, 'focused-critique', [{'role': 'user', 'content': CONCERN}])


if __name__ == '__main__':
    main()
