import os
import pty
import select
import subprocess
import sys
import tty

binary, home = sys.argv[1:]
master, slave = pty.openpty()
tty.setraw(slave)
chalk = """import chalk from 'chalk';
console.log(chalk.gray('No projects defined. Add one: agents projects add <name>'));"""


def capture(command, env):
    result = subprocess.run(command, env=env, cwd='../cli', stdout=slave, stderr=subprocess.PIPE, timeout=10)
    if result.returncode or not select.select([master], [], [], 1)[0]:
        raise AssertionError((result.returncode, result.stderr))
    return os.read(master, 4096)


for variables in [
    {}, {'TERM': 'alacritty'}, {'TERM': 'dumb', 'COLORTERM': 'truecolor'},
    {'COLORTERM': 'truecolor'}, {'TERM': 'xterm', 'CI': '1'},
    {'CI': '1', 'GITHUB_ACTIONS': '1'}, {'TERM': 'xterm', 'NO_COLOR': '1'},
    {'TERM': 'dumb', 'FORCE_COLOR': '1'}, {'TERM': 'xterm', 'FORCE_COLOR': '0'},
]:
    env = {'HOME': home, 'PATH': os.environ['PATH'], 'AGENTS_DISABLE_EVENT_LOG': '1', 'AGENTS_DISABLE_PERF': '1', **variables}
    expected = capture(['node', '--input-type=module', '-e', chalk], env)
    actual = capture([binary, 'projects', 'list'], env)
    if actual != expected:
        raise AssertionError((variables, expected, actual))
