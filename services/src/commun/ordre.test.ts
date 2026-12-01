import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JsMsg } from '@nats-io/jetstream';
import type { RedisClientType } from 'redis';
import type { Journal } from './journal.ts';
import { ordonnanceur } from './ordre.ts';

type Pannes = { set: boolean; eval: boolean; liberation: boolean };

function redisSimule(pannes: Pannes) {
  const valeurs = new Map<string, string>();
  const client = {
    async set(cle: string, valeur: string, options: { condition?: string }) {
      if (pannes.set) {
        throw new Error('Redis indisponible (set)');
      }
      if (options.condition === 'NX' && valeurs.has(cle)) {
        return null;
      }
      valeurs.set(cle, valeur);
      return 'OK';
    },
    async del(cle: string) {
      if (pannes.liberation) {
        throw new Error('Redis indisponible (del)');
      }
      return valeurs.delete(cle) ? 1 : 0;
    },
    async eval(_script: string, options: { keys: string[]; arguments: string[] }) {
      if (pannes.liberation || pannes.eval) {
        throw new Error('Redis indisponible (eval)');
      }
      const [cle] = options.keys;
      const [jeton] = options.arguments;
      if (valeurs.get(cle) === jeton) {
        valeurs.delete(cle);
        return 1;
      }
      return 0;
    },
  };
  return { redis: client as unknown as RedisClientType, valeurs };
}

function journalSimule() {
  const erreurs: string[] = [];
  const log: Journal = {
    info() {},
    alerte() {},
    erreur(message) {
      erreurs.push(message);
    },
  };
  return { log, erreurs };
}

function messageSimule(deliveryCount = 1) {
  const naks: number[] = [];
  const msg = {
    subject: 'bayam.whatsapp.evenements',
    info: { deliveryCount },
    nak(delai?: number) {
      naks.push(delai ?? 0);
    },
  };
  return { msg: msg as unknown as JsMsg, naks };
}

const PAS_DE_PANNE: Pannes = { set: false, eval: false, liberation: false };

test('verrou Redis indisponible : message repris plus tard, sans rejet, discussion suivante traitée', async () => {
  const pannes = { ...PAS_DE_PANNE, set: true };
  const { redis } = redisSimule(pannes);
  const { log, erreurs } = journalSimule();
  const dansLOrdre = ordonnanceur(redis, log, 'canal');
  const traites: string[] = [];
  const premier = messageSimule();
  await assert.doesNotReject(dansLOrdre('d1', premier.msg, async () => { traites.push('premier'); }));
  assert.deepEqual(traites, [] as string[]);
  assert.deepEqual(premier.naks, [5000]);
  assert.equal(erreurs.length, 1);
  pannes.set = false;
  const suivant = messageSimule();
  await dansLOrdre('d1', suivant.msg, async () => { traites.push('suivant'); });
  assert.deepEqual(traites, ['suivant']);
  assert.deepEqual(suivant.naks, []);
});

test('traitement en échec : nouvelle tentative avec délai croissant, verrou libéré', async () => {
  const { redis, valeurs } = redisSimule(PAS_DE_PANNE);
  const { log, erreurs } = journalSimule();
  const { msg, naks } = messageSimule(3);
  await ordonnanceur(redis, log, 'canal')('d1', msg, async () => {
    throw new Error('traitement');
  });
  assert.deepEqual(naks, [8000]);
  assert.equal(erreurs.length, 1);
  assert.equal(valeurs.size, 0);
});

test('verrou repris par une autre instance pendant le traitement : la libération ne le supprime pas', async () => {
  const { redis, valeurs } = redisSimule(PAS_DE_PANNE);
  const { log } = journalSimule();
  const { msg, naks } = messageSimule();
  await ordonnanceur(redis, log, 'canal')('d1', msg, async () => {
    valeurs.set('canal:verrou:d1', 'autre-instance');
  });
  assert.equal(valeurs.get('canal:verrou:d1'), 'autre-instance');
  assert.deepEqual(naks, []);
});

test('libération du verrou en échec : traitement acquitté, erreur journalisée, sans rejet', async () => {
  const { redis } = redisSimule({ ...PAS_DE_PANNE, liberation: true });
  const { log, erreurs } = journalSimule();
  const { msg, naks } = messageSimule();
  let traite = false;
  await assert.doesNotReject(ordonnanceur(redis, log, 'canal')('d1', msg, async () => {
    traite = true;
  }));
  assert.equal(traite, true);
  assert.deepEqual(naks, []);
  assert.equal(erreurs.length, 1);
});

test('verrou tenu par une autre instance : message repris plus tard, sans traitement', async () => {
  const { redis, valeurs } = redisSimule(PAS_DE_PANNE);
  valeurs.set('canal:verrou:d1', 'autre-instance');
  const { log } = journalSimule();
  const { msg, naks } = messageSimule();
  let traite = false;
  await ordonnanceur(redis, log, 'canal')('d1', msg, async () => {
    traite = true;
  });
  assert.equal(traite, false);
  assert.deepEqual(naks, [500]);
  assert.equal(valeurs.get('canal:verrou:d1'), 'autre-instance');
});

test('événements d’une même discussion traités l’un après l’autre', async () => {
  const { redis } = redisSimule(PAS_DE_PANNE);
  const { log } = journalSimule();
  const dansLOrdre = ordonnanceur(redis, log, 'canal');
  const ordre: string[] = [];
  const pause = new Promise<void>((ok) => setTimeout(ok, 20));
  await Promise.all([
    dansLOrdre('d1', messageSimule().msg, async () => {
      await pause;
      ordre.push('premier');
    }),
    dansLOrdre('d1', messageSimule().msg, async () => {
      ordre.push('second');
    }),
  ]);
  assert.deepEqual(ordre, ['premier', 'second']);
});
