#!/usr/bin/python3 -I
"""Resolve a clipboard route on every request, including after tmux reattach."""

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path.home() / '.config/pi-clipboard'


def command(*args):
    try:
        return subprocess.check_output(args, stderr=subprocess.DEVNULL, timeout=1, text=True).strip()
    except subprocess.SubprocessError as error:
        raise OSError(f'{args[0]} 查询失败') from error


def client():
    if not os.environ.get('TMUX'):
        return Path('/proc/self'), os.environ.get('LC_PI_BRIDGE')
    pane = os.environ.get('TMUX_PANE', '')
    if not re.fullmatch(r'%[0-9]+', pane):
        raise OSError('无法识别 tmux 窗格')
    window = command('tmux', 'display-message', '-p', '-t', pane, '#{window_id}')
    rows = command('tmux', 'list-clients', '-t', pane, '-F',
                   '#{client_activity} #{client_pid} #{client_readonly} #{window_id}')
    clients = []
    for row in rows.splitlines():
        activity, pid, readonly, current = row.split()
        if readonly == '0' and current == window:
            clients.append((int(activity), int(pid)))
    clients.sort(reverse=True)
    if not clients or (len(clients) > 1 and clients[0][0] == clients[1][0]):
        raise OSError('无法确定当前 tmux 客户端，请稍后重试')
    # tmux server and pane environments can belong to a previous attachment.
    proc = Path('/proc') / str(clients[0][1])
    env = (proc / 'environ').read_bytes().split(b'\0')
    tag = next((v.split(b'=', 1)[1].decode('ascii') for v in env if v.startswith(b'LC_PI_BRIDGE=')), None)
    return proc, tag


def token_path(tag):
    if not tag or not re.fullmatch(r'[A-Za-z0-9_-]{1,48}', tag):
        raise OSError('LC_PI_BRIDGE 设备名无效')
    return ROOT / ('token' if tag == 'default' else 'token.' + tag)


def pair():
    path = token_path(os.environ.get('LC_PI_BRIDGE', 'default'))
    secret = sys.stdin.buffer.read(67).rstrip(b'\r\n')
    if not re.fullmatch(rb'[0-9a-fA-F]{64}', secret):
        raise ValueError('无效配对数据')
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    ROOT.chmod(0o700)
    with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as tmp:
        try:
            tmp.write(secret)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def route():
    proc, tag = client()
    if tag is None:
        tag = 'default'
    path = token_path(tag)
    # A separate legacy tunnel cannot be associated with the interactive session.
    if os.environ.get('PI_BRIDGE_FIXED') == '1':
        return f'{tag}（固定）', 18944, path
    scope = next((line[3:] for line in (proc / 'cgroup').read_text().splitlines()
                  if line.startswith('0::') and re.search(r'/session-[0-9]+\.scope$', line)), None)
    if not scope:
        raise OSError('未找到独立 SSH 会话，需要 systemd 会话和 cgroup v2')
    # Match socket metadata only. Never try credentials against a list of ports.
    rows = command('ss', '-H', '-4', '-lntpe', 'src', '127.0.0.1')
    ports = []
    for row in rows.splitlines():
        fields = row.split()
        if 'cgroup:' + scope not in fields or f'uid:{os.getuid()}' not in fields:
            continue
        # sshd socket owners can be hidden by /proc permissions.
        if 'users:(' in row and not re.search(r'users:\(\("sshd(?:-session)?"', row):
            continue
        ports.append(int(fields[3].rsplit(':', 1)[1]))
    if not ports:
        raise OSError(f'{tag}：当前 SSH 连接没有反向转发，请从已配置 RemoteForward 的连接进入此会话')
    if len(ports) > 1:
        raise OSError(f'{tag}：本次 SSH 会话有 {len(ports)} 个候选端口，需要唯一的 IPv4 回环反向转发')
    return tag, ports[0], path


def endpoint():
    _, port, path = route()
    key = bytes.fromhex(path.read_text('ascii').strip())
    if len(key) != 32:
        raise ValueError('配对令牌无效')
    return ('127.0.0.1', port), key


if __name__ == '__main__':
    if sys.argv[1:] == ['--pair']:
        try:
            pair()
        except (OSError, ValueError) as error:
            sys.exit(str(error))
    elif sys.argv[1:] == ['--status']:
        try:
            device, port, token = route()
            state = '已配对' if token.is_file() and token.stat().st_size == 64 else '未配对'
            print(f'{device} → 127.0.0.1:{port}（{state}）')
        except (OSError, ValueError) as error:
            print(f'无法选择隧道：{error}')
    else:
        sys.exit('Usage: pi_bridge.py --status | --pair')
