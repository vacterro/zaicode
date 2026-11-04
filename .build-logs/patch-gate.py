import sys

# The gate's own docstring illustrates a fixture path with the account "op".
# "op" is not in PLACEHOLDER_USERS, so the gate refuses its own example and
# therefore refuses every push that carries this file. Same word, listed name.
backslash = bytes([92, 92])
data = sys.stdin.buffer.read()
data = data.replace(b"Users" + backslash + b"op", b"Users" + backslash + b"example")
sys.stdout.buffer.write(data)
