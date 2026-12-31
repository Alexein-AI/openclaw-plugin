.PHONY: test check

test:
	node --test tests/*.test.mjs

check: test
	npm pack --dry-run --json > /dev/null
