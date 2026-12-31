import os, pty, select, subprocess, sys, tty

master, slave = pty.openpty()
tty.setraw(slave)
stdin = slave if sys.argv[1] == 'tty' else subprocess.DEVNULL
child = subprocess.Popen(sys.argv[2:], stdin=stdin, stdout=slave)
while True:
    done = child.poll() is not None
    if select.select([master], [], [], 0 if done else 0.02)[0]:
        sys.stdout.buffer.write(os.read(master, 65536))
    elif done:
        break
os.close(slave)
sys.exit(child.returncode)
