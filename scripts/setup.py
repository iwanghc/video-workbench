"""Install executable/font assets for the core editor."""
from pathlib import Path
import os
import platform
import shutil
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parent.parent


def download(url, target):
    print(f'下载 {target.name}…', flush=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_suffix(target.suffix + '.part')
    try:
        with urllib.request.urlopen(url, timeout=120) as source, part.open('wb') as output:
            shutil.copyfileobj(source, output)
        part.replace(target)
    finally:
        part.unlink(missing_ok=True)


def main():
    if platform.system() != 'Linux':
        raise SystemExit('请使用 Docker 启动；严格内存处理依赖 Linux memfd。')
    for name in ('NotoSansSC', 'NotoSerifSC'):
        target = ROOT / 'public' / 'fonts' / f'{name}.ttf'
        if not target.exists():
            download(f'https://raw.githubusercontent.com/google/fonts/main/ofl/{name.lower()}/{name}%5Bwght%5D.ttf', target)
        license_path = target.parent / (name + '-OFL.txt')
        if not license_path.exists():
            download(f'https://raw.githubusercontent.com/google/fonts/main/ofl/{name.lower()}/OFL.txt', license_path)
    if not all(shutil.which(name) or (ROOT / 'tools' / name).exists() for name in ('ffmpeg', 'ffprobe')):
        arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}.get(platform.machine())
        if not arch:
            raise SystemExit('请手动安装 FFmpeg，并将 ffmpeg / ffprobe 加入 PATH。')
        with tempfile.TemporaryDirectory() as temp:
            archive = Path(temp) / 'ffmpeg.tar.xz'
            download(f'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-{arch}-static.tar.xz', archive)
            with tarfile.open(archive) as bundle:
                for name in ('ffmpeg', 'ffprobe'):
                    member = next(x for x in bundle.getmembers() if x.name.endswith('/' + name) and x.isfile())
                    target = ROOT / 'tools' / name
                    target.parent.mkdir(exist_ok=True)
                    with bundle.extractfile(member) as source, target.open('wb') as output:
                        shutil.copyfileobj(source, output)
                    os.chmod(target, 0o755)
    print('准备完成。运行 python3 -m server.app，然后打开 http://127.0.0.1:8001')


if __name__ == '__main__':
    try:
        main()
    except (OSError, StopIteration, tarfile.TarError) as exc:
        raise SystemExit(f'安装未完成：{exc}\n请检查网络后重新运行；已安装的文件会被保留。') from None
