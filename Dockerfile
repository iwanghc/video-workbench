FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN python3 scripts/setup.py && python3 scripts/setup_asr.py
EXPOSE 8001
CMD ["python3", "-m", "server.app", "--host", "0.0.0.0"]
