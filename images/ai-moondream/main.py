# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
import asyncio
import base64
import os
import time
import uuid
from typing import List, Literal, Optional, Union

import torch
from fastapi import FastAPI, HTTPException
from PIL import Image
from pydantic import BaseModel
from transformers import AutoModelForCausalLM, AutoTokenizer
import io

MODEL_ID = "vikhyatk/moondream2"
# The model runs its own code (trust_remote_code): pinned, so that it only changes after a review.
MODEL_REVISION = "5d6c926f44e26b07957b0dd315bbedcb4c17a5fe"
# float32 needs about 8 GB of memory. bfloat16 needs half, but is slow on CPUs without support for it.
MODEL_DTYPES = {"float32": torch.float32, "bfloat16": torch.bfloat16}
MODEL_DTYPE = MODEL_DTYPES[os.environ.get("MODEL_DTYPE", "float32")]

app = FastAPI()

print(f"Downloading/loading {MODEL_ID}...")
model = AutoModelForCausalLM.from_pretrained(
    MODEL_ID,
    revision=MODEL_REVISION,
    trust_remote_code=True,
    dtype=MODEL_DTYPE,
).to("cpu")
tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, revision=MODEL_REVISION, trust_remote_code=True)
model.eval()
print("Model loaded.")


class ImageUrl(BaseModel):
    url: str


class ContentPart(BaseModel):
    type: Literal["text", "image_url"]
    text: Optional[str] = None
    image_url: Optional[ImageUrl] = None


class ChatMessage(BaseModel):
    role: str
    content: Union[str, List[ContentPart]]


class ChatCompletionsRequest(BaseModel):
    model: Optional[str] = None
    messages: List[ChatMessage]
    temperature: Optional[float] = None
    max_completion_tokens: Optional[int] = None
    top_p: Optional[float] = None
    stop: Optional[Union[str, List[str]]] = None
    presence_penalty: Optional[float] = None
    frequency_penalty: Optional[float] = None
    tools: Optional[list] = None
    tool_choice: Optional[Union[str, dict]] = None


def _extract_prompt_and_image(messages: List[ChatMessage]):
    text_parts = []
    image = None
    for message in messages:
        content = message.content
        if isinstance(content, str):
            text_parts.append(content)
            continue
        for part in content:
            if part.type == "text" and part.text:
                text_parts.append(part.text)
            elif part.type == "image_url" and part.image_url:
                # data URI: "data:image/png;base64,<...>" — moondream's
                # caller (SelfHostedAdapter) always embeds images this way,
                # never as a remote URL.
                url = part.image_url.url
                b64 = url.split(",", 1)[1] if "," in url else url
                image = Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")
    return " ".join(text_parts).strip(), image


def _run_inference(image: Image.Image, question: str) -> str:
    # Prefer the newer one-shot `query()` API; fall back to the older
    # encode_image()+answer_question() pair for model revisions that
    # predate it — both ship under the same trust_remote_code module.
    if hasattr(model, "query"):
        return model.query(image, question)["answer"]
    encoded = model.encode_image(image)
    return model.answer_question(encoded, question, tokenizer)


@app.post("/v1/chat/completions")
async def chat_completions(request: ChatCompletionsRequest):
    prompt, image = _extract_prompt_and_image(request.messages)
    if image is None:
        raise HTTPException(status_code=400, detail="No image_url content part found in messages")
    if not prompt:
        prompt = "Describe this image."

    try:
        answer = await asyncio.to_thread(_run_inference, image, prompt)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

    prompt_tokens = len(tokenizer(prompt).input_ids)
    completion_tokens = len(tokenizer(answer).input_ids)

    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "moondream2",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": answer},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
    }


@app.get("/health")
async def health():
    return {"status": "ok"}
