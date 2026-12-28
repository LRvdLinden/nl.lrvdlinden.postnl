'use strict';

const Homey = require('homey');
const crypto = require('crypto');
const PostNLApi = require('../../lib/postnl-api');

class PostNLDriver extends Homey.Driver {
  async onInit() {
    // Device Flow triggers are initialized once on the Driver. Devices delegate
    // triggering here so Homey's card lifecycle is consistent for every account.
    this._flowTriggers = {
      new_mail: this.homey.flow.getDeviceTriggerCard('new_mail'),
      new_package: this.homey.flow.getDeviceTriggerCard('new_package'),
      delivery_window_known: this.homey.flow.getDeviceTriggerCard('delivery_window_known'),
      package_status_changed: this.homey.flow.getDeviceTriggerCard('package_status_changed'),
      package_delivered: this.homey.flow.getDeviceTriggerCard('package_delivered'),
      delivery_window_changed: this.homey.flow.getDeviceTriggerCard('delivery_window_changed'),
      package_event_changed: this.homey.flow.getDeviceTriggerCard('package_event_changed'),
      package_weight_known: this.homey.flow.getDeviceTriggerCard('package_weight_known'),
      package_dimensions_known: this.homey.flow.getDeviceTriggerCard('package_dimensions_known'),
      sync_failed: this.homey.flow.getDeviceTriggerCard('sync_failed'),
      login_expired: this.homey.flow.getDeviceTriggerCard('login_expired'),
    };

    this.homey.flow.getConditionCard('mail_expected').registerRunListener(async ({ device }) => Boolean(device && device.isMailExpected()));
    this.homey.flow.getConditionCard('packages_underway').registerRunListener(async ({ device }) => Boolean(device && device.hasPackagesUnderway()));
    this.homey.flow.getConditionCard('delivery_window_known').registerRunListener(async ({ device }) => Boolean(device && device.hasDeliveryWindowKnown()));
    this.homey.flow.getConditionCard('postnl_connected').registerRunListener(async ({ device }) => Boolean(device && device.isPostNLConnected()));
    this.homey.flow.getConditionCard('package_has_weight').registerRunListener(async ({ device }) => Boolean(device && device.currentPackageHasWeight()));
    this.homey.flow.getConditionCard('package_has_dimensions').registerRunListener(async ({ device }) => Boolean(device && device.currentPackageHasDimensions()));
    this.homey.flow.getConditionCard('package_status_is').registerRunListener(async ({ device, status }) => Boolean(device && device.currentPackageStatusIs(status)));
    this.homey.flow.getActionCard('sync_now').registerRunListener(async ({ device }) => {
      if (!device) throw new Error('No PostNL device selected.');
      await device.sync({ reason: 'flow', force: true });
      return true;
    });

    // Global Flow tags. Flow cards themselves remain device-specific.
    this._globalTokens = new Map();
  }

  _globalTokenDefinitions() {
    return {
      mail_expected: { type: 'boolean' },
      mail_count: { type: 'number' },
      mail_id: { type: 'string' },
      mail_title: { type: 'string' },
      mail_sender: { type: 'string' },
      mail_date: { type: 'string' },
      mail_unread: { type: 'boolean' },
      package_count: { type: 'number' },
      package_id: { type: 'string' },
      package_sender: { type: 'string' },
      package_receiver: { type: 'string' },
      package_title: { type: 'string' },
      package_barcode: { type: 'string' },
      package_status: { type: 'string' },
      package_status_raw: { type: 'string' },
      package_status_code: { type: 'string' },
      package_status_event: { type: 'string' },
      package_status_event_time: { type: 'string' },
      package_delivery_date: { type: 'string' },
      package_delivery_window: { type: 'string' },
      package_delivery_window_from: { type: 'string' },
      package_delivery_window_to: { type: 'string' },
      package_delivery_window_type: { type: 'string' },
      package_details_url: { type: 'string' },
      package_shipment_type: { type: 'string' },
      package_delivery_address_type: { type: 'string' },
      package_direction: { type: 'string' },
      package_created_at: { type: 'string' },
      package_delivered: { type: 'boolean' },
      package_shared_from: { type: 'string' },
      package_source_account_id: { type: 'string' },
      package_tracking: { type: 'string' },
      package_weight: { type: 'string' },
      package_weight_kg: { type: 'number' },
      package_dimensions: { type: 'string' },
      package_dimension_length: { type: 'number' },
      package_dimension_width: { type: 'number' },
      package_dimension_height: { type: 'number' },
      package_status_history: { type: 'string' },
      package_observation_code: { type: 'string' },
      package_canonical_status: { type: 'string' },
      package_pickup: { type: 'boolean' },
      package_pickup_point: { type: 'string' },
      next_delivery: { type: 'string' },
      connection_status: { type: 'string' },
      last_update: { type: 'string' },
      old_status: { type: 'string' },
      last_error: { type: 'string' },
      last_trigger: { type: 'string' },
      last_trigger_time: { type: 'string' },
      // Global image tokens are available in every Flow, whichever card started
      // it (unlike trigger tokens, which only exist when that card fired).
      package_image: { type: 'image' },
      mail_image: { type: 'image' },
    };
  }

  _globalTokenDeviceKey(device) {
    return crypto.createHash('sha1').update(String(device?.getData?.().id || device?.getId?.() || 'postnl')).digest('hex').slice(0, 10);
  }

  async ensureGlobalTokens(device) {
    const deviceKey = this._globalTokenDeviceKey(device);
    const deviceName = device?.getName?.() || this.homey.__('device.name');
    if (!this._globalTokens) this._globalTokens = new Map();
    if (!this._globalTokens.has(deviceKey)) this._globalTokens.set(deviceKey, new Map());
    const set = this._globalTokens.get(deviceKey);
    for (const [name, definition] of Object.entries(this._globalTokenDefinitions())) {
      if (set.has(name)) continue;
      const id = `postnl_${deviceKey}_${name}`;
      const title = `${deviceName} · ${this.homey.__(`global_tokens.${name}`)}`;
      let token;
      try {
        token = await this.homey.flow.createToken(id, { type: definition.type, title });
      } catch (error) {
        try { token = await this.homey.flow.getToken(id); }
        catch (_) { throw error; }
      }
      if (token) set.set(name, token);
    }
    return set;
  }

  async updateGlobalTokens(device, values = {}) {
    const set = await this.ensureGlobalTokens(device);
    const definitions = this._globalTokenDefinitions();
    await Promise.all(Object.entries(values).map(async ([name, value]) => {
      const token = set.get(name);
      const definition = definitions[name];
      if (!token || !definition) return;
      let safeValue = value;
      if (definition.type === 'image') {
        if (!value) return;
        await token.setValue(value).catch(error => this.error('[GlobalToken]', name, error));
        return;
      }
      if (definition.type === 'boolean') safeValue = Boolean(value);
      else if (definition.type === 'number') safeValue = Number.isFinite(Number(value)) ? Number(value) : 0;
      else safeValue = value == null ? '' : String(value);
      await token.setValue(safeValue).catch(error => this.error('[GlobalToken]', name, error));
    }));
  }

  async updateGlobalEventTokens(cardId, device, tokens = {}) {
    const common = { last_trigger: String(cardId || ''), last_trigger_time: new Date().toISOString() };
    if (cardId === 'new_mail') Object.assign(common, {
      mail_count: tokens.count, mail_id: tokens.id, mail_title: tokens.title, mail_sender: tokens.sender,
      mail_date: tokens.date, mail_unread: tokens.unread, mail_image: tokens.image,
    });
    if (['new_package', 'delivery_window_known', 'package_status_changed', 'package_delivered', 'delivery_window_changed', 'package_event_changed', 'package_weight_known', 'package_dimensions_known'].includes(cardId)) Object.assign(common, {
      package_id: tokens.id, package_sender: tokens.sender, package_receiver: tokens.receiver,
      package_title: tokens.title, package_barcode: tokens.barcode, package_status: tokens.status,
      package_status_raw: tokens.status_raw, package_status_code: tokens.status_code,
      package_status_event: tokens.status_event, package_status_event_time: tokens.status_event_time,
      package_delivery_date: tokens.delivery_date, package_delivery_window: tokens.delivery_window,
      package_delivery_window_from: tokens.delivery_window_from, package_delivery_window_to: tokens.delivery_window_to,
      package_delivery_window_type: tokens.delivery_window_type, package_details_url: tokens.details_url,
      package_shipment_type: tokens.shipment_type, package_delivery_address_type: tokens.delivery_address_type,
      package_direction: tokens.direction, package_created_at: tokens.created_at, package_delivered: tokens.delivered,
      package_shared_from: tokens.shared_from, package_source_account_id: tokens.source_account_id,
      package_tracking: tokens.package_tracking || tokens.barcode || tokens.id, package_weight: tokens.weight, package_weight_kg: tokens.weight_kg, package_dimensions: tokens.dimensions, package_dimension_length: tokens.dimension_length, package_dimension_width: tokens.dimension_width, package_dimension_height: tokens.dimension_height, package_status_history: tokens.status_history, package_observation_code: tokens.observation_code, package_canonical_status: tokens.canonical_status, package_pickup: tokens.pickup, package_pickup_point: tokens.pickup_point, old_status: tokens.old_status,
      package_image: tokens.package_image,
    });
    if (cardId === 'sync_failed') common.last_error = tokens.error;
    await this.updateGlobalTokens(device, common);
  }

  async triggerDeviceFlow(cardId, device, tokens = {}, state = {}) {
    const card = this._flowTriggers?.[cardId];
    if (!card) throw new Error(`PostNL Flow trigger not initialized: ${cardId}`);
    const safeTokens = Object.fromEntries(Object.entries(tokens || {}).filter(([, value]) => value !== undefined));
    try {
      this.log('[FlowTrigger]', cardId, device?.getName?.() || device?.getId?.() || 'unknown', JSON.stringify(
        Object.fromEntries(Object.entries(safeTokens).filter(([key]) => !['image', 'package_image'].includes(key)))
      ));
      await this.updateGlobalEventTokens(cardId, device, safeTokens).catch(error => this.error('[GlobalToken] event update failed', error));
      await card.trigger(device, safeTokens, state || {});
      this.log('[FlowTrigger]', cardId, 'accepted');
      return true;
    } catch (error) {
      this.error('[FlowTrigger]', cardId, 'failed', error);
      throw error;
    }
  }

  _createMemoryStorage() {
    const values = new Map();
    return { get: key => values.get(key), set: async (key, value) => values.set(key, value), unset: async key => values.delete(key) };
  }

  _createPairApi() {
    return new PostNLApi({ homey: this.homey, log: (...args) => this.log('[PairAuth]', ...args), storage: this._createMemoryStorage() });
  }

  _accountDevice(profile, api) {
    const username = String(profile?.username || '').trim();
    if (!username) throw new Error('PostNL did not return an account identifier.');
    const stable = crypto.createHash('sha256').update(username.toLowerCase()).digest('hex').slice(0, 24);
    return {
      name: this.homey.__('device.name'),
      data: { id: `postnl-${stable}` },
      store: {
        username,
        auth: api.exportAuth(),
        snapshot: { letters: [], liveLetters: [], packages: [], updatedAt: null, account: profile || null, mailApiStatus: 'unknown', mailApiError: null },
      },
    };
  }

  async onPair(session) {
    const api = this._createPairApi();
    let profile = null;
    session.setHandler('login_credentials', async ({ username, password } = {}) => {
      await api.loginWithPassword(username, password);
      profile = await api.fetchProfile();
      if (!profile?.username) profile = { ...(profile || {}), username: String(username || '').trim() };
      return { authenticated: true, username: profile.username, device: this._accountDevice(profile, api) };
    });
  }

  async onRepair(session, device) {
    const api = this._createPairApi();
    session.setHandler('login_credentials', async ({ username, password } = {}) => {
      await api.loginWithPassword(username, password);
      let profile = await api.fetchProfile();
      if (!profile?.username) profile = { ...(profile || {}), username: String(username || '').trim() };
      await device.updateCredentials(api.exportAuth(), profile);
      return true;
    });
  }
}

module.exports = PostNLDriver;
