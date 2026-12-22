import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { initializeApp } from 'firebase/app';
import {
  collection, connectFirestoreEmulator, deleteDoc, doc, getDoc, getFirestore, serverTimestamp, setDoc, setLogLevel, writeBatch,
} from 'firebase/firestore/lite';

// Exercise the checked-in placeholders against a disposable local database.
setLogLevel('silent');
function client(uid, name = uid ?? 'guest', provider = 'anonymous') {
  const db = getFirestore(initializeApp({ projectId: 'demo-poker-trainer' }, name));
  const token = { sub: uid, firebase: { sign_in_provider: provider } };
  connectFirestoreEmulator(db, '127.0.0.1', 8181, uid ? { mockUserToken: token } : {});
  return db;
}
const emailClient = (uid, name = uid) => client(uid, name, 'password');
const owner = emailClient('alice');
const bot = client('REPORTS_BOT_UID_HERE');
const player = client('player');
const guest = client();
const denied = promise => assert.rejects(promise, { code: 'permission-denied' });
const path = 'users/alice/logs/2026-01-01_tablet_1';
const log = { device: 'tablet', day: '2026-01-01', events: {}, updatedAt: serverTimestamp() };

test('an email account syncs and resets only its own folder, including merged writes from two tabs', async () => {
  const ref = doc(owner, path);
  await Promise.all(['a', 'b'].map(id => setDoc(doc(emailClient('alice', id), path), { ...log, events: { [id]: id } }, { merge: true })));
  assert.deepEqual((await getDoc(ref)).data().events, { a: 'a', b: 'b' });
  // Signed out, anonymous (even in its own folder) and reports bot accounts, and another email account.
  const sameUidAnonymous = client('alice', 'alice-anon');
  for (const db of [guest, player, bot, sameUidAnonymous, emailClient('bob')]) {
    await denied(getDoc(doc(db, path)));
    await denied(setDoc(doc(db, path), log));
    await denied(deleteDoc(doc(db, path)));
  }
  await denied(setDoc(doc(player, 'users/player/logs/2026-01-01_tablet_1'), log));
  const bobPath = 'users/bob/logs/2026-01-01_tablet';
  await setDoc(doc(emailClient('bob', 'bob-own'), bobPath), log);
  await deleteDoc(doc(emailClient('bob', 'bob-own'), bobPath));
  await deleteDoc(ref);
  assert.equal((await getDoc(ref)).exists(), false);
});

test('log metadata must match the document and use server time', async () => {
  const device = crypto.randomUUID();
  const base = 'users/alice/logs/' + log.day + '_';
  for (const suffix of ['', '_1', '_37']) await setDoc(doc(owner, base + device + suffix), { ...log, device });
  await denied(setDoc(doc(owner, base + 'bad_device'), { ...log, device: 'bad_device' }));
  await denied(setDoc(doc(owner, base + device + '_12345'), { ...log, device }));
  await denied(setDoc(doc(owner, path), { ...log, count: 100001 }));
  for (const change of [{ updatedAt: new Date(0) }, { day: '2026-01-02' }, { device: 'phone' }]) {
    await denied(setDoc(doc(owner, path), { ...log, ...change }));
  }
});

const report = { category: 'bug', title: 'Title', text: 'Details', details: '', createdAt: serverTimestamp() };
async function send(db, uid, fields = {}, duplicate = false) {
  const reports = collection(db, 'reports');
  const ref = doc(reports);
  const batch = writeBatch(db);
  batch.set(doc(db, 'reportLimits', uid), { last: serverTimestamp(), reportId: ref.id });
  batch.set(ref, { ...report, ...fields });
  if (duplicate) batch.set(doc(reports), report);
  await batch.commit();
  return ref;
}

test('reports require sign-in, valid fields and the sender’s own rate limit', async () => {
  await denied(send(guest, 'guest'));
  await denied(send(player, 'other'));
  await denied(setDoc(doc(collection(player, 'reports')), report));
  for (const fields of [{ github: 'bad--name' }, { text: 'a'.repeat(3001) }, { extra: true }, { createdAt: new Date(0) }]) {
    await denied(send(player, 'player', fields));
  }
  const sent = await send(player, 'player', { text: '♠'.repeat(3000), github: 'valid-name' });
  await denied(send(player, 'player'));
  await denied(getDoc(sent));
  await denied(deleteDoc(sent));
  const ref = doc(bot, sent.path);
  assert.ok((await getDoc(ref)).exists());
  await deleteDoc(ref);
  await wait(61_000);
  await send(player, 'player');
});

test('one timestamp cannot authorize two reports in the same batch', async () => {
  await denied(send(client('second'), 'second', {}, true));
});
