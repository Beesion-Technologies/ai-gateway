// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';

// ElevenLabs voice ids are opaque hashes, not names: an OpenAI voice name
// (alloy, cedar...) that reaches an ElevenLabs call must never be taken for one.
const VOICE_ID_PATTERN = /^[a-zA-Z0-9]{15,}$/;

module.exports = { VOICE_ID_PATTERN };
