.PHONY: test check

# The plugin's tests: Node.js alone. The hooks script runs for real, against a stand-in for
# Alexein's API on 127.0.0.1; nothing beyond this computer is reached.
test:
	node --test tests/*.test.mjs

# The tests, and the package as npm would publish it (nothing is published).
check: test
	npm pack --dry-run --json > /dev/null
