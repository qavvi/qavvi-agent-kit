# Transcribe a voice note locally

Use Qavvi's optional English speech model to transcribe a short WAV recording on your CPU. This feature runs in the Agent Kit. Speech-only mode rejects hosted chat, retrieval and browser requests. The transcript stays on the machine unless you share it or use an app that sends it elsewhere.

## Install and start

Use a trusted checkout on Node.js 24.22.1 or later. From the kit root run the following commands.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix speech
npm run fetch --prefix speech
npm test --prefix speech
npm run private:speech
```

Setup downloads dependencies and about 43 MB of [Whisper tiny English files](https://huggingface.co/Xenova/whisper-tiny.en/tree/79fb389fc764e7c395bd330e9531d9d32ada7049). Both setup and startup check file sizes and SHA-256 hashes against [the pinned manifest](../speech/assets.mjs). Files are cached in `~/.cache/qavvi/whisper-tiny.en/`. Processing can run offline. The speech process loads verified files locally, disables remote model downloads and receives audio in memory.

## Convert one recording

In a second terminal, use an existing WAV file and choose a fresh output path in a private directory. The input must contain 1 to 30 seconds of mono, 16 kHz signed 16-bit PCM. If needed, convert a recording locally with an installed copy of FFmpeg.

```sh
ffmpeg -n -i note.m4a -map_metadata -1 -fflags +bitexact -ac 1 -ar 16000 -c:a pcm_s16le short.wav
node examples/local-transcribe.mjs short.wav --out note.txt
```

The example uses the existing [relay key](private-relay.md), sends a generic file name to loopback and refuses to overwrite an existing transcript. It requests owner-only file permissions on POSIX and keeps transcript text out of terminal output. Audio and text files on disk are readable plaintext. Choose a directory that isn't synchronized to the cloud. Review the result before relying on names, dates, numbers or quotes. Quiet clips may return no text. The model can mishear or invent words.

## Connect a local app

Send an authenticated multipart POST to `http://127.0.0.1:4107/v1/audio/transcriptions` with the local bearer key. Include one `file` and `model=qavvi/whisper-tiny-en`. Optional fields are `language=en` and `response_format=json`. The entire multipart body must fit 1 MiB. A successful reply includes a JSON `text` string and the header `X-Qavvi-Execution: local`. The header describes the local path. It is not a signed receipt or hardware attestation.

There is no automatic switch to hosted transcription. The relay requires explicit opt-in at startup and rejects unsupported files. Stop the server with Control-C when you finish.
