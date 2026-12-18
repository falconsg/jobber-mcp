import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { type Vault, VaultStore } from './store';

type Args<K extends keyof VaultStore> = Parameters<VaultStore[K]>;

/**
 * One instance holds everything. Each method hands over to VaultStore;
 * `implements` makes the build fail when one is forgotten.
 */
export class JobberVault extends DurableObject<Env> implements Record<keyof VaultStore, unknown> {
  private readonly store: VaultStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new VaultStore(ctx.storage.sql as never);
  }

  connection() { return this.store.connection(); }
  beginConnectionChange(...a: Args<'beginConnectionChange'>) { return this.store.beginConnectionChange(...a); }
  finishConnectionChange(...a: Args<'finishConnectionChange'>) { return this.store.finishConnectionChange(...a); }
  disconnect() { return this.store.disconnect(); }
  createSession(...a: Args<'createSession'>) { return this.store.createSession(...a); }
  session(...a: Args<'session'>) { return this.store.session(...a); }
  endSession(...a: Args<'endSession'>) { return this.store.endSession(...a); }
  propose(...a: Args<'propose'>) { return this.store.propose(...a); }
  proposal(...a: Args<'proposal'>) { return this.store.proposal(...a); }
  proposals(...a: Args<'proposals'>) { return this.store.proposals(...a); }
  doneTwin(...a: Args<'doneTwin'>) { return this.store.doneTwin(...a); }
  setWarnings(...a: Args<'setWarnings'>) { return this.store.setWarnings(...a); }
  reject(...a: Args<'reject'>) { return this.store.reject(...a); }
  claim(...a: Args<'claim'>) { return this.store.claim(...a); }
  finish(...a: Args<'finish'>) { return this.store.finish(...a); }
  resolve(...a: Args<'resolve'>) { return this.store.resolve(...a); }
  addAudit(...a: Args<'addAudit'>) { return this.store.addAudit(...a); }
  audit(...a: Args<'audit'>) { return this.store.audit(...a); }
}

export const vaultFor = (env: Env): Vault => env.VAULT.getByName('main') as unknown as Vault;
