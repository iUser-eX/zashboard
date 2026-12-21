"""Publish both panel packages together on the rolling Alpha release."""

import hashlib
import json
import os
from pathlib import Path
import subprocess


repo = os.environ['GH_REPO']
channel = os.environ['CHANNEL']
version = os.environ['VERSION']
commit = os.environ['COMMIT']
api = f'repos/{repo}'
assets = ('dist.zip', 'dist-no-fonts.zip', 'SHA256SUMS')


def gh(*args):
    return subprocess.check_output(['gh', *args], text=True).strip()


def release():
    items = json.loads(gh('api', f'{api}/releases?per_page=100'))
    for item in items:
        if item['tag_name'] == channel:
            if not item['prerelease'] or item['author']['login'] != 'github-actions[bot]':
                raise ValueError('The Alpha tag belongs to another publisher')
            return item
    return None


def rename(asset, name):
    gh('api', '--method', 'PATCH', f"{api}/releases/assets/{asset['id']}", '-f', f'name={name}')


def remove(asset):
    gh('api', '--method', 'DELETE', f"{api}/releases/assets/{asset['id']}")


def recover(info):
    # The release title changes only after all three new assets pass verification.
    live = {a['name']: a for a in info['assets']}
    for name, asset in live.items():
        if name.startswith('pending-') and name[8:] in assets:
            remove(asset)
        elif name.startswith('previous-'):
            for original in assets:
                if not name.endswith('-' + original):
                    continue
                if name == f"previous-{info['name']}-{original}":
                    remove(asset)
                else:
                    if original in live:
                        remove(live[original])
                    rename(asset, original)
                break


def verify(info, prefix=''):
    live = {a['name']: a for a in info['assets']}
    for name in assets:
        asset = live.get(prefix + name)
        digest = 'sha256:' + hashlib.sha256(Path(name).read_bytes()).hexdigest()
        if not asset or asset['state'] != 'uploaded' or asset.get('digest') != digest:
            raise ValueError(f'Unverified release asset: {prefix}{name}')
    return live


def check_head():
    if gh('api', f'{api}/commits/main', '--jq', '.sha') != commit:
        raise ValueError('A newer main commit is available')


def publish():
    check_head()
    info = release()
    if not info:
        gh('release', 'create', channel, '--draft', '--prerelease', '--target', commit,
           '--title', version, '--notes', '')
        info = release()
    recover(info)
    url = f'https://github.com/{repo}'
    upstream = os.environ['UPSTREAM']
    links = [f'[Source]({url}/commit/{commit})',
             f"[Workflow]({url}/blob/{os.environ['GITHUB_SHA']}/.github/workflows/build.yml)",
             f"[Build]({url}/actions/runs/{os.environ['GITHUB_RUN_ID']})"]
    if upstream:
        links.insert(0, f'[Upstream](https://github.com/Zephyruso/zashboard/commit/{upstream})')
    notes = ('dist.zip includes all four fonts. dist-no-fonts.zip uses system fonts.\n\n'
             + ' · '.join(links))
    try:
        if info['draft']:
            gh('release', 'upload', channel, *assets, '--clobber')
        else:
            pending = ['pending-' + name for name in assets]
            for name, temp in zip(assets, pending):
                os.link(name, temp)
            gh('release', 'upload', channel, *pending)
            staged = verify(release(), 'pending-')
            check_head()
            for name, temp in zip(assets, pending):
                if name in staged:
                    rename(staged[name], f'previous-{version}-{name}')
                rename(staged[temp], name)
        verify(release())
        check_head()
        gh('api', '--method', 'PATCH', f"{api}/releases/{info['id']}",
           '-f', f'name={version}', '-f', f'body={notes}', '-f', f'target_commitish={commit}',
           '-F', 'draft=false', '-F', 'prerelease=true', '-f', 'make_latest=false')
    finally:
        recover(release())

    final = release()
    if final['draft'] or final['name'] != version or set(verify(final)) != set(assets):
        raise ValueError('Incomplete Alpha publication')
    # Updating a release does not advance an already existing Git tag.
    if gh('api', f'{api}/git/ref/tags/{channel}', '--jq', '.object.sha') != commit:
        gh('api', '--method', 'PATCH', f'{api}/git/refs/tags/{channel}',
           '-f', f'sha={commit}', '-F', 'force=false')


if __name__ == '__main__':
    publish()
