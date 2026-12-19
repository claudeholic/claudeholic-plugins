#!/usr/bin/env python3
"""Engine entry on Linux/macOS - the command the mux daemon runs as its single engine.

Decides at EVERY engine start (not at session start), from config.env:
- ready    -> os.execve() into the engine venv interpreter running engine_main.py. exec replaces this
              process, so no launcher stays resident (skill rule R1);
- not ready -> serve a tiny stdlib MCP server with the same tool list whose every tool call returns
              setup instructions (so a session started before setup sees the tools and a clear message).
Because the decision is taken here and not in the per-session wrapper, a daemon started by an old
session after `whatsapp-ctl setup` still gets the real engine.

Also makes sure a plugin-managed bridge is running (detached helper; never an external bridge).
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import waplugin_common as c  # noqa: E402


def main():
    c.ensure_dirs()
    cfg = c.load_config()
    if cfg.get('MODE') == 'managed':
        c.spawn_detached_helper([sys.executable, os.path.join(c.LIB_DIR, 'whatsapp_ctl.py'), 'ensure-bridge',
                                 '--quiet'])
    problems = c.readiness(cfg)
    if problems:
        c.log('engine', 'not ready:', '; '.join(problems))
        c.serve_not_ready(problems, 'Follow the section about "WhatsApp plugin is not ready" in the '
                                    '`whatsapp` skill of this plugin (start with `whatsapp-ctl status`; '
                                    'pairing needs the user and their phone). Do not retry the call before that.')
        return
    py = cfg['VENV_PYTHON']
    env = c.engine_env(cfg)
    c.log('engine', 'exec', py, 'store', cfg.get('STORE_DIR'))
    os.execve(py, [py, os.path.join(c.LIB_DIR, 'engine_main.py')], env)


if __name__ == '__main__':
    main()
