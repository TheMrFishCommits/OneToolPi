"""Count the tokens pi sends before the first user message.

Input: one or more JSON files written by tools/dump-turn0.ts (or directories of them).
Counts the system prompt and each declared tool definition with the o200k_base tokenizer.

    pip install tiktoken
    python tools/count_tokens.py turn0.json
"""

import glob
import json
import os
import sys

import tiktoken

ENCODING = tiktoken.get_encoding("o200k_base")


def count(text: str) -> int:
    return len(ENCODING.encode(text))


def dump_files(arguments):
    for argument in arguments:
        if os.path.isdir(argument):
            yield from sorted(glob.glob(os.path.join(argument, "*.json")))
        else:
            yield argument


def main(arguments) -> int:
    if not arguments:
        print(__doc__)
        return 2
    for path in dump_files(arguments):
        with open(path, encoding="utf-8") as handle:
            dump = json.load(handle)
        if not isinstance(dump, dict) or "systemPrompt" not in dump or "declaredTools" not in dump:
            continue  # not a dump-turn0 file
        prompt = dump["systemPrompt"] or ""
        tools = {
            tool["name"]: count(
                json.dumps(
                    {"name": tool["name"], "description": tool["description"], "parameters": tool["parameters"]},
                    separators=(",", ":"),
                )
            )
            for tool in dump["declaredTools"]
        }
        prompt_tokens = count(prompt)
        tool_tokens = sum(tools.values())
        print(f"== {os.path.basename(path)}")
        print(f"   model         : {dump.get('model')}")
        print(f"   system prompt : {prompt_tokens} tokens ({len(prompt)} chars)")
        print(f"   tools         : {tool_tokens} tokens across {len(tools)} tool(s)")
        for name, tokens in sorted(tools.items(), key=lambda item: -item[1]):
            print(f"                   {name}: {tokens}")
        print(f"   TOTAL         : {prompt_tokens + tool_tokens} tokens")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
