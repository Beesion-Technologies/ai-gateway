# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
"""
blz-ai-presidio — Presidio Analyzer with a built-in allow list per language.

The analyzer only accepts an allow list per request. This wrapper adds the
words of ALLOW_LIST_FILE (one per line, `#` comments) to every analysis, so
the words the NER model of this language always mistakes for names or places
("Hola", "Pedile", "Olá", "CPF"…) are maintained once, in the image, instead
of in every Secure Data policy. A policy's own `allowList` (sent by the
gateway in the request) is still honoured and added on top.

Words are matched as whole detections, case-insensitively: Presidio's regex
mode uses search(), so each word is anchored (`^word$`) — otherwise "Ela"
would also drop a real name like "Rafaela".
"""
import os
import re

from presidio_analyzer import AnalyzerEngine

import app as presidio_app


def _load(path):
    if not path or not os.path.exists(path):
        return []
    words = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            word = line.split("#", 1)[0].strip()
            if word:
                words.append(word)
    return words


BUILT_IN = [f"^{re.escape(w)}$" for w in _load(os.environ.get("ALLOW_LIST_FILE"))]
_analyze = AnalyzerEngine.analyze


def _analyze_with_built_in(self, *args, allow_list=None, allow_list_match="exact", regex_flags=None, **kwargs):
    if BUILT_IN:
        requested = list(allow_list or [])
        if allow_list_match != "regex":
            requested = [f"^{re.escape(w)}$" for w in requested]
        allow_list = BUILT_IN + requested
        allow_list_match = "regex"
        regex_flags = (regex_flags if regex_flags is not None else re.DOTALL | re.MULTILINE) | re.IGNORECASE
    return _analyze(self, *args, allow_list=allow_list, allow_list_match=allow_list_match, regex_flags=regex_flags, **kwargs)


AnalyzerEngine.analyze = _analyze_with_built_in


def create_app():  # noqa
    return presidio_app.create_app()
