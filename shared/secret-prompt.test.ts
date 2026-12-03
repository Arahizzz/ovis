import { expect, it } from "bun:test";
import { promptHasCursor, promptSet, secretPrompt, validSecret } from "./secret-prompt.ts";

const OLDER = [
  "[sudo] password for alice:", "alice@server's password:", "Password:", "Password for alice:",
  "Enter passphrase:", "Enter passphrase for key '/tmp/key':", "Enter PIN:", "Enter PIN for token:",
  "Repeat password:", "Verify password:", "Confirm password:",
];

const NEWER = [
  "Password for 'https://alice@github.com':", "Password for 'https://alice@git.example.com:8443':",
  "Password for 'https://alice%40example.com@github.com':", "Password for 'https://alice smith@github.com':",
  "Password for 'https://alice@[fe80::1]:8443':", "Password for 'https://org@dev.azure.com/org/My%20Project/_git/repo':",
  "Password for 'smtp://alice%40example.com@smtp.example.com:587':", "alice@fe80::1's password:", "alice@2001:db8::7%eth0's password:",
  "Enter passphrase for /home/alice/.ssh/id_ed25519:", "Enter passphrase for /home/alice/.ssh/id_ed25519 (will confirm each use):",
  "Enter passphrase for alice@laptop:", "Bad passphrase, try again for /home/alice/.ssh/id_ed25519:",
  "Enter passphrase for C:\\Users\\alice/.ssh/id_ed25519:", "Enter passphrase for PKCS#11:",
  "Enter passphrase for /home/alice/.ssh/id:work:", "Enter passphrase for alice@laptop: work key:",
  "Bad passphrase, try again for /home/alice/keys/my:key:", 'Enter passphrase for "/home/alice/.ssh/id_ed25519":',
  'Enter passphrase for "C:\\Users\\alice\\.ssh\\id_ed25519":', 'Enter passphrase for "/home/alice/.ssh/id_ed25519" (empty for no passphrase):',
  "Enter passphrase (empty for no passphrase):", "Enter same passphrase again:", "Enter old passphrase:",
  "Enter new passphrase (empty for no passphrase):", "Enter passphrase for key '/home/andy/notes/id_ed25519':",
  "Enter passphrase for /home/andy/notes/id_ed25519:", "Enter passphrase for /home/y/n/id_ed25519:",
  "Password for 'https://alice@example.com/team-y/n-tools.git':", "Password for 'https://alice@example.com/team-y/n/repo.git':",
  "Enter passphrase for /srv/team-y/n/key:", "Enter passphrase for key 'C:/y/n/id_ed25519':",
];

it("recognizes only a short secret request on the last nonempty line", () => {
  for (const p of OLDER) expect(secretPrompt(`previous output\r\n ${p} \r\n\n`)).toBe(p);
  for (const s of ["", "Password?", "Password: y/n", "Enter PIN for y/n:", "Please enter your password:", "Example: Password:", "Password:\n$ ", `Password for ${"x".repeat(120)}:`]) {
    expect(secretPrompt(s)).toBeNull();
  }
});

it("recognizes git's HTTPS password, a passphrase asked by ssh-add or ssh-keygen and an IPv6 host's password", () => {
  for (const p of NEWER) expect(secretPrompt(`$ git push\n${p} `)).toBe(p);
  expect([
    secretPrompt("$ git push\nPassword for 'https:\n//alice@github.com':", 20),
    secretPrompt("Enter passphrase for /home/alice/keys/compan\ny/n-prod:", 44),
    secretPrompt("Enter passphrase for key '/keys/a\u2028b':"),
  ]).toEqual([
    "Password for 'https://alice@github.com':",
    "Enter passphrase for /home/alice/keys/company/n-prod:",
    "Enter passphrase for key '/keys/a\u2028b':",
  ]);
  for (const s of [
    "Username for 'https://github.com':", "Password for 'https://alice@github.com': ok",
    "Password for 'https://alice@github.com' and 'b':", "Enter passphrase for /home/alice/.ssh/id:work: ok",
    "Bad passphrase, try again:", "see alice@fe80::1's password:", "Enter passphrase for key [y/n]:",
    "Password for alice (y/N):", "Password for alice y / n:", "Password for alice, y/n:", "Password for alice -y/n:",
    "Enter passphrase for key,y/n:", "Password for alice (y/n/q):", "Enter passphrase for key [Y/n/skip]:",
    "Password for alice y/n/a:", "Enter passphrase for key y/n/q:", "Password for alice 'y/n':",
    'Password for alice "y/n":', "Enter the passphrase again:",
  ]) expect(secretPrompt(s)).toBeNull();
});

it("reads the password asks of an interactive ssh sign-in, doas, sudo in any language, sudo-rs, passwd, mysql, gpg and openssl", () => {
  for (const p of [
    "(alice@mac.local) Password:", "(alice@fe80::1) Password:", "doas (alice@host) password:",
    "[sudo] alice의 암호:", "[sudo] Passwort für alice:", "[sudo] alice 的密码：", "[sudo: authenticate] Password:",
    "Current password:", "New password:", "Retype new password:", "Enter password:", "enter password for repository:",
    "Passphrase:", "Enter PEM pass phrase:", "Verifying - Enter PEM pass phrase:", "Enter pass phrase for server.key:",
  ]) {
    expect([secretPrompt(`$ make deploy\n${p} `), secretPrompt(p, Infinity, 1), secretPrompt(p, Infinity, 2), promptSet(p)]).toEqual([p, null, null, 3]);
  }
  for (const s of [
    "[sudo: input needed] Username:", "(alice@host) Verification code:", "(alice@host) Password: ok",
    "Enter the password:", "The new password:", "A passphrase:", "[sudo] alice의 암호: 틀림",
  ]) expect(secretPrompt(s)).toBeNull();
});

it("counts a prompt only while the cursor is on its line", () => {
  const git = ["$ git push", "Password for 'https://alice@github.com':", "", ""];
  const starts = [10, 11, 12, 13];
  const pad = (w: number, ...rows: string[]) => rows.map((r) => r.padEnd(w));
  const xtermWrap = ["$ git push", "Password for 'https://alice@github.com': ", ""];
  const sshWrap = ["$ ssh-add", "Enter passphrase for /home/alice/.ssh/id_ed25519: ", ""];
  const cases: [string[], number[], number, number, number, boolean][] = [
    [git, starts, 11, 41, 80, true], [git, starts, 12, 0, 80, false], [git, starts, 10, 10, 80, false],
    [git, starts, 12, 1, 40, true], [git, starts, 12, 0, 40, false], [git, starts, 13, 1, 40, false], [git, starts, 12, 1, 42, false],
    [pad(80, ...git), starts, 12, 41, 80, false],
    [pad(80, "$ sudo ls", "Password: ", ""), [0, 1, 2], 2, 10, 80, false],
    [pad(80, "$ sudo ls", "Password: ", ""), [0, 1, 2], 1, 10, 80, true],
    [pad(40, ...git), starts, 12, 1, 40, true], [pad(41, ...git), starts, 12, 1, 41, true], [pad(42, ...git), starts, 12, 1, 42, false],
    [xtermWrap, [0, 1, 3], 3, 11, 30, false], [xtermWrap, [0, 1, 3], 2, 11, 30, true],
    [["Password for 'https:", "//alice@github.com':", ""], [0, 1, 2], 2, 1, 20, true],
    [["Password for 'https://alice@github.com':", "x"], [0, 1], 1, 1, 40, true],
    [["Password for 'https://alice@github.com':", "x", ""], [0, 1, 2], 2, 1, 40, false],
    [sshWrap, [20, 21, 24], 21, 1, 17, true], [sshWrap, [20, 21, 24], 22, 1, 17, true],
    [sshWrap, [20, 21, 24], 23, 1, 17, true], [sshWrap, [20, 21, 24], 24, 0, 17, false],
    [["Password:"], [0], 0, 9, 80, true], [["", ""], [0, 1], 0, 0, 80, false], [[], [], 0, 0, 80, false],
  ];
  for (const [lines, s, row, col, width, expected] of cases) expect(promptHasCursor(lines, s, row, col, width)).toBe(expected);
});

it("reads the prompts of a server that lists secret-prompts-2 as that server does", () => {
  for (const p of NEWER) expect([secretPrompt(p, Infinity, 2), secretPrompt(p), secretPrompt(p, Infinity, 1), promptSet(p)]).toEqual([p, p, null, 2]);
  expect([secretPrompt("Password for alice y/n/a:", Infinity, 2), secretPrompt("Password for alice y/n/a:")]).toEqual(["Password for alice y/n/a:", null]);
  for (const p of ["Password:", "[sudo] password for alice:", "alice@server's password:", "Enter passphrase for key '/tmp/key':"]) {
    expect([secretPrompt(p, Infinity, 2), promptSet(p)]).toEqual([p, 1]);
  }
});

it("reads only the prompts an earlier server takes when asked to, and each of those either way", () => {
  for (const p of NEWER) expect(secretPrompt(`$ git push\n${p} `, Infinity, 1)).toBeNull();
  for (const p of OLDER) expect([secretPrompt(p, Infinity, 1), secretPrompt(p)]).toEqual([p, p]);
  expect(secretPrompt("Enter passph\nrase for key\n '/tmp/a-ver\ny-long-priva\nte-key':", 12, 1)).toBe("Enter passphrase for key '/tmp/a-very-long-private-key':");
});

it("rejects multiline and terminal-control secrets while preserving spaces and Unicode", () => {
  expect(validSecret("  한글🔒  ")).toBe(true);
  for (const v of [null, "", "x".repeat(4097), "one\ntwo", "one\rtwo", "\u001b[200~", "\u0003", "\u007f", "\u009b"]) expect(validSecret(v)).toBe(false);
  for (const p of ["Enter passphrase (empty for no passphrase):", 'Enter passphrase for "/home/alice/.ssh/id_ed25519" (empty for no passphrase):', "Enter new passphrase (empty for no passphrase):", "Enter same passphrase again:"]) {
    expect([validSecret("", p), validSecret("one\ntwo", p)]).toEqual([true, false]);
  }
  for (const p of ["Password:", "Enter old passphrase:", "Password for 'https://alice@github.com':", "Enter passphrase for /home/alice/.ssh/id_ed25519:"]) expect(validSecret("", p)).toBe(false);
});

it("joins only right-edge continuations of a narrow prompt", () => {
  for (const [screen, width, expected] of [
    ["Enter passphrase for key '/tmp/my private key for testing\n':\n", 57, "Enter passphrase for key '/tmp/my private key for testing':"],
    ["Enter passphrase for key\n'/tmp/key':", "Enter passphrase for key ".length, "Enter passphrase for key '/tmp/key':"],
    ["Enter passphrase for key\n '/tmp/key':", "Enter passphrase for key".length, "Enter passphrase for key '/tmp/key':"],
    ["Enter passph\nrase for key\n '/tmp/a-ver\ny-long-priva\nte-key':", 12, "Enter passphrase for key '/tmp/a-very-long-private-key':"],
    ["$ ssh-add\nEnter pass\nphrase for\n key '/tmp\n/key':", 10, "Enter passphrase for key '/tmp/key':"],
    ["$ ssh-add\nEnter passphrase for key '/home/u/프로젝트/비밀키/아주긴디렉터리이름입니다/한국\n어경로/id_ed25519':", 80, "Enter passphrase for key '/home/u/프로젝트/비밀키/아주긴디렉터리이름입니다/한국 어경로/id_ed25519':"],
    ["$ ssh-add\nEnter passphrase for\n key '密钥密钥密钥密\n钥':", 20, "Enter passphrase for key '密钥密钥密钥密钥':"],
    ["Enter passphrase for key '/tmp/\n키':", 32, "Enter passphrase for key '/tmp/ 키':"],
    ["Enter passphrase for key '🫠🫠x\nfoo':", 31, "Enter passphrase for key '🫠🫠xfoo':"],
    ["Enter passphrase for key '👨‍👩‍👧x\nfoo':", 29, "Enter passphrase for key '👨‍👩‍👧xfoo':"],
    ["Enter passphrase for key '/home/u/프로젝트\n':", 80, null],
    ["Enter passphrase for key\n'/tmp/key':", 80, null],
    ["This is prose that ends\nPassword?", 24, null],
  ] as const) expect(secretPrompt(screen, width)).toBe(expected);
});
