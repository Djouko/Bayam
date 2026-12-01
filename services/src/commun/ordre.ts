// Ordre garanti par discussion : chaîne de traitements en mémoire, verrou Redis entre instances. Deux événements
// d'une même discussion ne sont jamais traités en même temps ni dans le désordre ; les autres avancent en parallèle.

import { randomUUID } from 'node:crypto';
import type { JsMsg } from '@nats-io/jetstream';
import type { RedisClientType } from 'redis';
import { texteErreur, type Journal } from './journal.ts';

const LIBERER_VERROU = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

export function ordonnanceur(redis: RedisClientType, log: Journal, prefixe: string) {
  const chaines = new Map<string, Promise<void>>();
  return async function dansLOrdre(cle: string, msg: JsMsg, traiter: (msg: JsMsg) => Promise<void>): Promise<void> {
    const verrou = `${prefixe}:verrou:${cle}`;
    const jeton = randomUUID();
    const precedent = chaines.get(cle) ?? Promise.resolve();
    const courant = precedent
      .then(() => traiterSousVerrou(redis, log, verrou, jeton, msg, traiter))
      .catch((e: unknown) => log.erreur('ordre interrompu', { sujet: msg.subject, erreur: texteErreur(e) }));
    chaines.set(cle, courant);
    await courant;
    if (chaines.get(cle) === courant) {
      chaines.delete(cle);
    }
  };
}

async function traiterSousVerrou(
  redis: RedisClientType,
  log: Journal,
  verrou: string,
  jeton: string,
  msg: JsMsg,
  traiter: (msg: JsMsg) => Promise<void>,
): Promise<void> {
  let pris: string | null;
  try {
    pris = await redis.set(verrou, jeton, { condition: 'NX', expiration: { type: 'PX', value: 60_000 } });
  } catch (e) {
    log.erreur('verrou Redis indisponible, nouvelle tentative', { sujet: msg.subject, erreur: texteErreur(e) });
    msg.nak(5_000);
    return;
  }
  if (!pris) {
    msg.nak(500); // une autre instance traite cette discussion : on repasse juste après
    return;
  }
  try {
    await traiter(msg);
  } catch (e) {
    const essai = msg.info.deliveryCount;
    log.erreur('traitement en échec, nouvelle tentative', { sujet: msg.subject, essai, erreur: texteErreur(e) });
    msg.nak(Math.min(60_000, 1000 * 2 ** essai));
  } finally {
    await libererVerrou(redis, log, verrou, jeton, msg);
  }
}

async function libererVerrou(redis: RedisClientType, log: Journal, verrou: string, jeton: string, msg: JsMsg): Promise<void> {
  try {
    await redis.eval(LIBERER_VERROU, { keys: [verrou], arguments: [jeton] });
  } catch (e) {
    log.erreur('verrou non libéré : il expire seul après 60 s', { sujet: msg.subject, erreur: texteErreur(e) });
  }
}
