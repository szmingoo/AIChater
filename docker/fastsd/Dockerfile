FROM ghcr.io/astral-sh/uv:python3.11-trixie-slim

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends git build-essential libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=fastsd_source /requirements.txt /tmp/fastsd-requirements.txt
RUN uv pip install --system --no-cache-dir \
    torch==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cpu
RUN uv pip install --system --no-cache-dir -r /tmp/fastsd-requirements.txt \
    --index-url https://pypi.tuna.tsinghua.edu.cn/simple

COPY --from=fastsd_source /src/ ./src/
COPY --from=fastsd_source /configs/ ./configs/
COPY settings.yaml ./configs/settings.yaml
RUN sed -i '/^[[:alpha:]]:/d' configs/openvino-lcm-models.txt \
    && printf '\n%s\n' /models/flux3-image-klein-int4-ov >> configs/openvino-lcm-models.txt

ENV DEVICE=cpu PYTHONUNBUFFERED=1 GRADIO_SERVER_NAME=0.0.0.0 GRADIO_SERVER_PORT=7860 \
    GRADIO_ANALYTICS_ENABLED=False HF_HOME=/data/huggingface QT_QPA_PLATFORM=offscreen \
    LD_LIBRARY_PATH=/usr/local/lib/python3.11/site-packages/openvino/libs

CMD ["python", "src/app.py", "--webui"]
