import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildMacApplyUpdateScript,
  cleanupUpdateArtifacts,
} from '../src/main/updater-cleanup';
import {
  applyMirrorPrefix,
  compareSemver,
  parseSha256Sums,
  selectPlatformAsset,
  type ReleaseAssetInfo,
} from '../src/shared/updater-utils';

test('Updater semver 比较：正确处理 v 前缀、主次修订号与预发布版本', () => {
  assert.equal(compareSemver('1.4.0', '1.3.1'), 1);
  assert.equal(compareSemver('v1.4.0', '1.4.0'), 0);
  assert.equal(compareSemver('1.3.9', '1.4.0'), -1);
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.4.0', '1.4.0-beta.1'), 1);
  assert.equal(compareSemver('1.4.0-beta.2', '1.4.0-beta.1'), 1);
});

test('Updater SHA256SUMS 解析：支持标准空格与星号格式并规范文件名', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const map = parseSha256Sums(
    `# comment\n${hashA}  release/cyz-1.4.0-arm64-mac.zip\n${hashB} *cyz-1.4.0-x64-win.zip\ninvalid line`,
  );
  assert.equal(map.get('cyz-1.4.0-arm64-mac.zip'), hashA);
  assert.equal(map.get('cyz-1.4.0-x64-win.zip'), hashB.toLowerCase());
  assert.equal(map.get('missing.zip'), undefined);
});

test('Updater 平台包选择：macOS arm64 优先选 arm64 zip，其次 arm64 dmg；Windows 优先选 x64 setup.exe，其次 zip', () => {
  const assets: ReleaseAssetInfo[] = [
    { name: 'SHA256SUMS.txt', browserDownloadUrl: 'https://github.com/r/SHA256SUMS.txt', size: 200 },
    { name: 'cyz-1.4.0-arm64.dmg.blockmap', browserDownloadUrl: 'https://github.com/r/bm', size: 100 },
    { name: 'cyz-1.4.0-arm64.dmg', browserDownloadUrl: 'https://github.com/r/arm64.dmg', size: 150 },
    { name: 'cyz-1.4.0-arm64-mac.zip', browserDownloadUrl: 'https://github.com/r/arm64-mac.zip', size: 145 },
    { name: 'cyz-1.4.0-x64.dmg', browserDownloadUrl: 'https://github.com/r/x64.dmg', size: 152 },
    { name: 'cyz-1.4.0-win-x64.zip', browserDownloadUrl: 'https://github.com/r/win-x64.zip', size: 140 },
    { name: 'cyz-1.4.0-win-x64-setup.exe', browserDownloadUrl: 'https://github.com/r/win-x64-setup.exe', size: 142 },
  ];
  assert.equal(selectPlatformAsset(assets, 'darwin', 'arm64')?.name, 'cyz-1.4.0-arm64-mac.zip');
  assert.equal(selectPlatformAsset(assets, 'darwin', 'x64')?.name, 'cyz-1.4.0-x64.dmg');
  assert.equal(selectPlatformAsset(assets, 'win32', 'x64')?.name, 'cyz-1.4.0-win-x64-setup.exe');
  assert.equal(
    selectPlatformAsset(assets.filter((a) => !a.name.endsWith('.exe')), 'win32', 'x64')?.name,
    'cyz-1.4.0-win-x64.zip',
  );
});

test('Updater 镜像前缀：仅对 HTTPS GitHub 下载链接生效，绝不污染 localhost 或非 HTTPS', () => {
  assert.equal(
    applyMirrorPrefix('https://github.com/a/b/releases/download/v1.4.0/app.zip', 'https://ghfast.top'),
    'https://ghfast.top/https://github.com/a/b/releases/download/v1.4.0/app.zip',
  );
  assert.equal(
    applyMirrorPrefix('http://127.0.0.1:9999/app.zip', 'https://ghfast.top/'),
    'http://127.0.0.1:9999/app.zip',
  );
  assert.equal(
    applyMirrorPrefix('https://github.com/a/b/app.zip', 'http://insecure.example.com'),
    'https://github.com/a/b/app.zip',
  );
});

test('Updater 清理：移除旧版/当前版安装包、apply-update.sh、.part、非版本与残缺目录及空 updates 根目录，保留用户文件', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-updater-clean-'));
  try {
    const prefsFile = path.join(userData, 'preferences.json');
    const aiFile = path.join(userData, 'ai-config.json');
    const zhixueFile = path.join(userData, 'zhixue-profiles.json');
    fs.writeFileSync(prefsFile, '{"themeId":"studio-light"}', 'utf8');
    fs.writeFileSync(aiFile, '{"provider":"openai"}', 'utf8');
    fs.writeFileSync(zhixueFile, '{}', 'utf8');

    const updatesRoot = path.join(userData, 'updates');
    fs.mkdirSync(path.join(updatesRoot, '1.4.0'), { recursive: true });
    fs.writeFileSync(path.join(updatesRoot, '1.4.0', 'cyz-1.4.0-arm64-mac.zip'), Buffer.alloc(1024, 1));

    fs.mkdirSync(path.join(updatesRoot, '1.4.2', 'staged', 'cyz.app', 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(updatesRoot, '1.4.2', 'cyz-1.4.2-win-x64-setup.exe'), Buffer.alloc(2048, 2));
    fs.writeFileSync(path.join(updatesRoot, '1.4.2', 'staged', 'cyz.app', 'Contents', 'Info.plist'), 'plist');

    fs.mkdirSync(path.join(updatesRoot, 'mnt'), { recursive: true });
    fs.writeFileSync(path.join(updatesRoot, 'mnt', 'temp.txt'), 'temp');

    fs.mkdirSync(path.join(updatesRoot, '1.5.0', 'staged'), { recursive: true });
    fs.writeFileSync(path.join(updatesRoot, '1.5.0', 'partial.zip.part'), Buffer.alloc(512, 3));

    fs.writeFileSync(path.join(updatesRoot, 'apply-update.sh'), '#!/bin/sh\necho hi\n');
    fs.writeFileSync(path.join(updatesRoot, 'stray.exe.part'), Buffer.alloc(256, 4));

    const res = cleanupUpdateArtifacts({
      userDataDir: userData,
      currentVersion: '1.4.2',
    });

    assert.equal(fs.existsSync(updatesRoot), false, 'updates root should be removed when completely empty');
    assert.ok(res.removedCount >= 6);
    assert.ok(res.freedBytes >= 1024 + 2048 + 512 + 256);
    assert.equal(res.pendingLockedCount, 0);
    assert.equal(fs.existsSync(prefsFile), true);
    assert.equal(fs.existsSync(aiFile), true);
    assert.equal(fs.existsSync(zhixueFile), true);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('Updater 清理：保留已就绪的高版本下载目录，并在下载指定新版本前清理其他版本', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-updater-keep-'));
  try {
    const updatesRoot = path.join(userData, 'updates');
    const readyDir = path.join(updatesRoot, '1.5.0');
    fs.mkdirSync(readyDir, { recursive: true });
    fs.writeFileSync(path.join(readyDir, 'cyz-1.5.0-arm64-mac.zip'), Buffer.alloc(1024, 9));

    const res1 = cleanupUpdateArtifacts({
      userDataDir: userData,
      currentVersion: '1.4.2',
    });
    assert.equal(fs.existsSync(readyDir), true, 'Valid staged newer version must be kept on startup');
    assert.equal(res1.removedCount, 0);

    const res2 = cleanupUpdateArtifacts({
      userDataDir: userData,
      currentVersion: '1.4.2',
      keepVersion: '1.5.1',
    });
    assert.equal(fs.existsSync(readyDir), false, 'Older pending download should be removed when downloading keepVersion');
    assert.equal(fs.existsSync(updatesRoot), false);
    assert.equal(res2.removedCount, 1);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test('Updater 清理：安全清理含软链接的 macOS .app.cyz-old 备份目录而不伤及当前应用本体', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cyz-updater-macold-'));
  try {
    const userData = path.join(tmp, 'userData');
    fs.mkdirSync(userData, { recursive: true });

    const appDir = path.join(tmp, 'cyz的教师工作台.app');
    const backupDir = `${appDir}.cyz-old`;
    fs.mkdirSync(path.join(appDir, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'Contents', 'Info.plist'), 'current-app', 'utf8');

    const fwDir = path.join(backupDir, 'Contents', 'Frameworks', 'Demo.framework');
    fs.mkdirSync(path.join(fwDir, 'Versions', 'A'), { recursive: true });
    fs.writeFileSync(path.join(fwDir, 'Versions', 'A', 'Demo'), Buffer.alloc(512, 7));
    fs.symlinkSync('A', path.join(fwDir, 'Versions', 'Current'));
    fs.symlinkSync('..', path.join(fwDir, 'Versions', 'A', 'LoopLink'));

    const res = cleanupUpdateArtifacts({
      userDataDir: userData,
      currentVersion: '1.4.2',
      targetMacAppPath: appDir,
    });

    assert.equal(fs.existsSync(backupDir), false, '.cyz-old backup bundle should be removed');
    assert.equal(fs.existsSync(appDir), true, 'Current .app bundle must never be deleted');
    assert.equal(res.removedCount, 1);
    assert.equal(res.freedBytes, 512);
    assert.equal(res.pendingLockedCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('macOS 自动替换脚本：刷新 LaunchServices、清理备份与下载目录、自删除并支持失败回滚', () => {
  const script = buildMacApplyUpdateScript();
  assert.ok(script.includes('lsregister -f "$TARGET"'));
  assert.ok(script.includes('rm -rf "$BACKUP"'));
  assert.ok(script.includes('rm -rf "$CLEANUP_DIR"'));
  assert.ok(script.includes('rm -f "$SCRIPT_PATH"'));
  assert.ok(script.includes('rmdir "$UPDATES_ROOT"'));
  assert.ok(script.includes('mv "$BACKUP" "$TARGET"'));
});
