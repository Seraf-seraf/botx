"""Run both local SDK suites and compare public methods and successful cases."""

from collections import Counter
import inspect
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

_SDK = Path(__file__).resolve().parent
_JS = _SDK / 'js'
_PYTHON = _SDK / 'python'


class _Result(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.scenarios = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.scenarios.append(test.shortDescription())


def _check(label, js, python):
    for language, names, other in [('JavaScript', js, python), ('Python', python, js)]:
        if not names or not all(names):
            raise SystemExit(f'{language} — отсутствуют названия для проверки «{label}»')
        for name, count in Counter(names).items():
            if count > 1:
                raise SystemExit(f'{language} — повторяется «{name}»')
        for name in sorted(set(names) - set(other)):
            print(f'Только в {language} — {name}', file=sys.stderr)
    if set(js) != set(python):
        raise SystemExit(1)
    print(f'{label} в обоих SDK — {len(js)}')


def main():
    sys.path.insert(0, str(_PYTHON))
    from botx_client import BotxClient

    api = subprocess.check_output([
        'node', '--input-type=module', '-e',
        """import {createBotx} from './botx.mjs';
        const client = createBotx({apiKey: 'test'});
        console.log(JSON.stringify(Object.keys(client).filter(k => typeof client[k] === 'function')));
        await client.close();""",
    ], cwd=_JS, text=True)
    js_methods = [re.sub(r'[A-Z]', lambda m: '_' + m[0].lower(), name)
                  for name in json.loads(api)]
    python_methods = [name for name, _ in inspect.getmembers(BotxClient, inspect.iscoroutinefunction)
                      if not name.startswith('_')]
    _check('Методы клиента', js_methods, python_methods)

    node = subprocess.run(['node', '--test', '--test-reporter=tap'],
                          cwd=_JS, stdout=subprocess.PIPE, encoding='utf-8')
    if node.returncode:
        sys.stderr.write(node.stdout)
        raise SystemExit(node.returncode)
    js = re.findall(r'^ok \d+ - (.+)$', node.stdout, re.MULTILINE)
    tests = unittest.defaultTestLoader.discover(str(_PYTHON / 'tests'))
    result = unittest.TextTestRunner(resultclass=_Result).run(tests)
    if not result.wasSuccessful() or result.testsRun != len(result.scenarios):
        raise SystemExit(1)
    _check('Пройденные сценарии', js, result.scenarios)


if __name__ == '__main__':
    main()
