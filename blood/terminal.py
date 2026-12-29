import os, pty, select, subprocess, sys, tty

master, slave = pty.openpty()
tty.setraw(slave)
stdin = slave if sys.argv[1] == 'tty' else subprocess.DEVNULL
child = subprocess.Popen(sys.argv[2:], stdin=stdin, stdout=slave)
while True:
    # macOS drops unread output about 0.5 s after the last writer closes, so slave stays open here.
    done = child.poll() is not None
    if select.select([master], [], [], 0 if done else 0.02)[0]:
        sys.stdout.buffer.write(os.read(master, 65536))
    elif done:
        break
sys.exit(child.returncode)
