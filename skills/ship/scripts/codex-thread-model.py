#!/usr/bin/env python3
"""Print the model and the reasoning level a Codex Cloud thread really uses, read in the status line of the official CLI.

Usage: codex-thread-model.py <engine> <codex-home> <thread-id>     Prints: REAL_MODEL=gpt-6.3-astra REAL_EFFORT=xhigh

`codex exec --cloud` does not say which model answers, and the cloud replaces defaults it cannot confirm with its own, silently.
The thread is opened in a hidden terminal, read, and left: no message is sent, no command typed. Exit 1 when nothing was read.
"""
import fcntl, os, pty, re, select, signal, struct, sys, termios, time

LINE = re.compile(r'\b(gpt-[\w.\-]+)\s+(low|medium|high|xhigh|max|ultra|persistent)\b')
UUID = re.compile(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}')


def plain(raw):
    text = raw.decode('utf8', 'replace')
    text = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', text)
    return re.sub(r'\x1b.', '', re.sub(r'\x1b\[[0-9;?>=]*[A-Za-z]', ' ', text))


def read_model(raw):
    found = LINE.findall(plain(raw))
    return found[-1] if found else None


def main(engine, home, thread, limit=40):
    env = {k: v for k, v in os.environ.items() if not re.match(r'OPENAI_|CODEX_|ANTHROPIC_|CLAUDE', k)}
    env.update(CODEX_HOME=home, TERM='xterm-256color')
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir('/tmp')
        os.execve(engine, [engine, 'resume', '--cloud', '--no-alt-screen', '-c', 'forced_login_method="chatgpt"', thread], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 200, 0, 0))
    raw, end = b'', time.time() + limit
    try:
        while time.time() < end:
            if not select.select([fd], [], [], 0.5)[0]:
                if read_model(raw): break
                continue
            try: chunk = os.read(fd, 65536)
            except OSError: break
            raw += chunk
            for ask, answer in ((b'\x1b[6n', b'\x1b[1;1R'), (b'\x1b[c', b'\x1b[?62;c'), (b'\x1b]11;?', b'\x1b]11;rgb:0000/0000/0000\x07'),
                                (b'\x1b]10;?', b'\x1b]10;rgb:ffff/ffff/ffff\x07')):
                if ask in chunk: os.write(fd, answer)
    finally:
        try: os.kill(pid, signal.SIGTERM); os.waitpid(pid, 0)
        except (ProcessLookupError, ChildProcessError): pass
    return read_model(raw)


if __name__ == '__main__':
    if len(sys.argv) != 4 or not UUID.fullmatch(sys.argv[3]): sys.exit(__doc__)
    got = main(*sys.argv[1:])
    if not got: sys.exit('the model could not be read')
    print(f'REAL_MODEL={got[0]} REAL_EFFORT={got[1]}')
