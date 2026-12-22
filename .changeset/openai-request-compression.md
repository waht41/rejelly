---
"@rejelly/adapter-openai": minor
"@rejelly/evil-jelly": minor
---

Support a custom fetch transport in the OpenAI adapter and negotiate Zstd compression for large OpenAI requests in Evil Jelly. The default auto mode may send a background probe that consumes quota. Set OPENAI_REQUEST_COMPRESSION=off to disable both probing and compression.
