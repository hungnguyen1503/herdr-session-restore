# Re-recording `session-restore.gif`

The GIF is rendered from `session-restore.demo.json`; it is never a screenshot.

```bash
pip install pillow
python scripts/make_demo_gif.py --spec docs/demo/session-restore.demo.json --out docs/demo/session-restore.gif
```

The renderer rejects a spec that leaks a real path, hostname, ticket id,
employer name or employee id. Keep the example text generic.
