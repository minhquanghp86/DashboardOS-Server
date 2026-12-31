# tinyasr (ASR engine bundled in Dashboard OS Server)

- Upstream: https://github.com/dkaraush/tinyasr — pinned commit `c2e03f2` (2026-12-29)
- File: `tinyasr.wasm` (WebAssembly single-thread build from `web/tinyasr.wasm`), sha256 `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7`
- License: Apache License 2.0 (`LICENSE` in this directory), including the model files.
- Models are NOT bundled in the repository/image; download separately to `/data/tinyasr/models` with `scripts/setup-tinyasr-models.sh`:
  - `vi.tzf.gz` (Vietnamese Zipformer INT4, 35.1 MiB) sha256 `3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb`
  - `silero_vad.onnx.gz` (Silero VAD v5/v6, 1.9 MiB) sha256 `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`
  - `tinypar.tpar.gz` (paragraph/line-break model, 700 KiB, optional) sha256 `e8b35212b43fd673de7fd86ced813fe44a2b126132a52b1c394d227e04917f4c`
- Attribution: tinyasr models were trained primarily on YODAS v3 (ESPnet, CC BY 3.0, https://huggingface.co/datasets/espnet/yodas3). Voice activity detection uses Silero VAD (MIT, https://github.com/snakers4/silero-vad).
