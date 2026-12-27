# Repeated thoughts

A model running with thinking turned down can fill its reasoning with a stock
line. The history carries it back on every request, so it spreads.

```yaml
thinking_cleanup:
  enabled: true
  drop:                       # optional: never send these, not even once
    - '^let me calculate that: 27 times 43'
  max_chars: 200              # optional: longer thoughts are left alone
```

The first copy of a thought stays and later copies are left out of what is
sent, so earlier messages do not change from one request to the next and the
provider's prefix cache holds. The session file keeps everything. Only plain
reasoning text is touched; signed thinking (Anthropic) is sent as it came.
The log names a line when its copies reach 3, 10, 30, 100 and 300.

To find lines worth listing under `drop`:

```bash
bun scripts/repeated-thoughts.ts ~/.pi/agent/sessions/<agent-dir>/ --since 2026-01-01
```
