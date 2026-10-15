"""Install local speech recognition; downloads only packages and model assets."""
from pathlib import Path
import argparse
import json
import subprocess
import urllib.request
import venv

ROOT = Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser(description='安装离线字幕识别依赖和模型')
    parser.add_argument('--model', choices=['tiny', 'base', 'small', 'medium'], default='small')
    args = parser.parse_args()
    environment = ROOT / '.venv'
    if not (environment / 'bin' / 'python').exists():
        venv.EnvBuilder(with_pip=True).create(environment)
    python = str(environment / 'bin' / 'python')
    subprocess.run([python, '-m', 'pip', 'install', '-r', str(ROOT / 'requirements-asr.txt')], check=True)
    target = ROOT / 'tools' / 'asr-small'
    target.mkdir(parents=True, exist_ok=True)
    # Plain HTTPS downloads also work on proxy environments without Xet.
    repository = f'Systran/faster-whisper-{args.model}'
    with urllib.request.urlopen(f'https://huggingface.co/api/models/{repository}', timeout=60) as response:
        revision = json.load(response)['sha']
    for name in ('config.json', 'tokenizer.json', 'vocabulary.txt', 'model.bin'):
        path = target / name
        installed = target / 'model-revision.json'
        matching = installed.exists() and json.loads(installed.read_text()).get('revision') == revision
        if path.exists() and matching:
            continue
        print(f'下载 {args.model}/{name}…', flush=True)
        part = path.with_suffix(path.suffix + '.part')
        try:
            with urllib.request.urlopen(f'https://huggingface.co/{repository}/resolve/{revision}/{name}?download=true', timeout=120) as source, part.open('wb') as output:
                while chunk := source.read(1024 * 1024):
                    output.write(chunk)
            part.replace(path)
        finally:
            part.unlink(missing_ok=True)
    (target / 'model-revision.json').write_text(json.dumps({'model': args.model, 'revision': revision}))
    print('本地字幕识别已安装。启动：python3 -m server.app --host 0.0.0.0 --port 8001')


if __name__ == '__main__':
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f'识别功能安装未完成：{exc}。请检查网络后重试。') from None
