'use strict';

const Homey = require('homey');
const fs = require('fs');
const path = require('path');
const PostNLApi = require('../../lib/postnl-api');
const localizePackageStatus = require('../../lib/status-i18n');
const { renderDeliveryCard, renderNoPackageCard, loadDeliveryVan, hhmm, canRenderText } = require('../../lib/delivery-image');
const { language: appLanguage, intlLocale } = require('../../lib/i18n');

const WIDGET_SYNC_REASONS = new Set(['widget', 'widget-live']);
const WIDGET_SYNC_MIN_INTERVAL_MS = 3 * 60 * 1000;

class PostNLDevice extends Homey.Device {
  async onInit() {
    this._latestMailImageId = null;
    this._latestPackageImageState = null;
    this._packageImageCache = new Map();
    this._packageCameraImage = null;
    this._packageImageBuffer = null;
    this._activePackageForImage = null;
    this._packageImageTimer = null;
    this._letterImageCache = new Map();
    this._syncing = null;
    this._lastSyncFinishedAt = 0;
    this._packageImageKey = null;
    this._storage = {
      get: key => this.getStoreValue(key),
      set: (key, value) => this.setStoreValue(key, value),
      unset: key => this.unsetStoreValue(key),
    };
    this.api = new PostNLApi({ homey: this.homey, log: (...args) => this.log(...args), storage: this._storage });
    this.snapshot = this.getStoreValue('snapshot') || { letters: [], liveLetters: [], packages: [], updatedAt: null };

    await this._ensureCapabilities();
    await this._ensurePackageCameraImage();
    this._startPackageImageRefresh();
    await this.applySnapshot(this.snapshot, null);
    if (this.api.hasCredentials()) this.homey.setTimeout(() => this.sync({ reason: 'device-init' }).catch(this.error), 5000);
  }

  async onUninit() {
    if (this._packageImageTimer) this.homey.clearInterval(this._packageImageTimer);
    this._packageImageTimer = null;
  }

  hasAccountCredentials() { return this.api?.hasCredentials() || Boolean(this.getStoreValue('auth')); }

  async _ensureCapabilities() {
    for (const capability of ['postnl_delivery_date', 'postnl_delivery_window', 'postnl_package_status', 'postnl_package_sender', 'postnl_package_receiver', 'postnl_package_tracking', 'postnl_package_event', 'postnl_package_status_time', 'postnl_package_delivered', 'postnl_package_shipment_type', 'postnl_package_weight', 'postnl_package_weight_kg', 'postnl_package_dimensions', 'postnl_package_length', 'postnl_package_width', 'postnl_package_height', 'postnl_package_status_history', 'postnl_package_observation_code', 'postnl_package_canonical_status', 'postnl_package_pickup', 'postnl_package_pickup_point']) {
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }
  }

  async importLegacyAccount(auth, snapshot) {
    await this.api.replaceAuth(auth);
    if (snapshot) {
      this.snapshot = snapshot;
      await this.setStoreValue('snapshot', snapshot);
    }
    await this.applySnapshot(this.snapshot, null);
  }

  async updateCredentials(auth, profile = null) {
    await this.api.replaceAuth(auth);
    if (profile?.username) await this.setStoreValue('username', profile.username);
    await this.setAvailable().catch(this.error);
    return this.sync({ reason: 'repair-login', force: true });
  }

  async sync({ reason = 'manual', force = false } = {}) {
    if (this._syncing) return this._syncing;
    // Every open "Mijn Post" widget asks for a live sync every 60 seconds, per
    // dashboard/phone/tablet. Each full sync downloads mail scans and Track &
    // Trace data, which repeatedly pushed Homey over the app memory limit.
    // Widget-initiated syncs are therefore served from the recent snapshot.
    if (WIDGET_SYNC_REASONS.has(reason) && this._lastSyncFinishedAt && (Date.now() - this._lastSyncFinishedAt) < WIDGET_SYNC_MIN_INTERVAL_MS) {
      return this.snapshot;
    }
    this._syncing = this._sync({ reason, force }).finally(() => {
      this._syncing = null;
      this._lastSyncFinishedAt = Date.now();
    });
    return this._syncing;
  }

  async _sync({ reason }) {
    if (!this.api.hasCredentials()) {
      const error = new Error(this.homey.__('errors.not_authenticated'));
      error.code = 'AUTH_REAUTH_REQUIRED';
      if (!['interval', 'startup', 'device-init', 'midnight'].includes(reason)) throw error;
      return this.snapshot;
    }

    const previous = this.snapshot || { letters: [], liveLetters: [], packages: [] };
    try {
      const live = await this.api.fetchAll();
      // My Post is live-only: keep only the mail items currently returned by PostNL.
      // Images are hydrated for the current response only; removed items are not archived locally.
      const liveLetters = [];
      // Reuse scans that are already in memory for the same mail item. Earlier
      // builds downloaded and base64-encoded every scan again on every sync.
      const knownScans = new Map((previous.liveLetters || [])
        .filter(item => item?.imageData && item?.id)
        .map(item => [`${item.id}|${item.imageUrl || ''}`, item.imageData]));
      // Fetch new scans sequentially so only one image is in flight at a time.
      for (const item of (live.letters || []).slice(0, 10)) {
        const next = { ...item };
        const known = knownScans.get(`${item.id}|${item.imageUrl || ''}`);
        if (known) next.imageData = known;
        else if (item.imageUrl) {
          try { next.imageData = await this.api.fetchImage(item.imageUrl); }
          catch (error) { this.log('Live mail image fetch failed', item.id, error.message); }
        }
        liveLetters.push(next);
      }
      knownScans.clear();
      const current = {
        letters: liveLetters,
        liveLetters,
        packages: live.packages,
        updatedAt: new Date().toISOString(),
        account: live.account || null,
        mailApiStatus: live.mailApiStatus || 'unknown',
        mailApiError: live.mailApiError || null,
        reason,
      };
      this.snapshot = current;
      // Do not persist base64 scans in Homey's device store. They are fetched
      // again on the next live sync; keeping them in RAM is enough for widgets.
      const storedSnapshot = {
        ...current,
        letters: (current.letters || []).map(({ imageData, ...item }) => item),
        liveLetters: (current.liveLetters || []).map(({ imageData, ...item }) => item),
      };
      await this.setStoreValue('snapshot', storedSnapshot);
      this._pruneLetterImageCache(current.liveLetters || []);
      await this.handleSnapshotChanges(previous, current);
      if (current.mailApiStatus === 'temporarily_unavailable') {
        const previousMailError = String(previous.mailApiError || '');
        const currentMailError = String(current.mailApiError || this.homey.__('errors.mail_unavailable'));
        if (previous.mailApiStatus !== 'temporarily_unavailable' || previousMailError !== currentMailError) {
          await this.triggerSyncFailed(currentMailError).catch(this.error);
        }
      }
      await this.setStoreValue('loginExpiredFlowNotified', false);
      this._lastSyncError = null;
      await this.applySnapshot(current, null);
      return current;
    } catch (error) {
      this._lastSyncError = error;
      // A PostNL outage (5xx / HTML error page) is not an expired login.
      const authExpired = error?.code !== 'POSTNL_UNAVAILABLE' && (error?.code === 'AUTH_REAUTH_REQUIRED' || error?.code === 'AUTH_EXPIRED' || [401, 403].includes(Number(error?.statusCode)));
      this.error('[PostNLDevice] sync_failed', JSON.stringify({ reason, ...this.api.safeErrorInfo(error), ...this.api.getAuthDiagnostics() }));
      if (authExpired) {
        const alreadyTriggered = this.getStoreValue('loginExpiredFlowNotified') === true;
        if (!alreadyTriggered) {
          await this.triggerLoginExpired().catch(this.error);
          await this.setStoreValue('loginExpiredFlowNotified', true);
        }
      }
      await this.triggerSyncFailed(error.message).catch(this.error);
      // Never expose stale mail when live PostNL retrieval fails.
      const failed = {
        ...previous,
        letters: [],
        liveLetters: [],
        // "Last update" only moves after a successful sync.
        updatedAt: previous.updatedAt || null,
        lastErrorAt: new Date().toISOString(),
        mailApiStatus: 'temporarily_unavailable',
        mailApiError: error.message || String(error),
      };
      this.snapshot = failed;
      await this.setStoreValue('snapshot', failed);
      await this.applySnapshot(failed, error);
      throw error;
    }
  }


  _flowDriver() {
    return this.driver || this.homey.drivers.getDriver('account');
  }

  async _triggerDeviceFlow(cardId, tokens = {}, state = {}) {
    return this._flowDriver().triggerDeviceFlow(cardId, this, tokens, state);
  }

  async triggerNewMail(tokens = {}) { return this._triggerDeviceFlow('new_mail', tokens); }
  async triggerNewPackage(tokens = {}) { return this._triggerDeviceFlow('new_package', tokens); }
  async triggerDeliveryWindowKnown(tokens = {}) { return this._triggerDeviceFlow('delivery_window_known', tokens); }
  async triggerPackageStatusChanged(tokens = {}) { return this._triggerDeviceFlow('package_status_changed', tokens); }
  async triggerPackageDelivered(tokens = {}) { return this._triggerDeviceFlow('package_delivered', tokens); }
  async triggerDeliveryWindowChanged(tokens = {}) { return this._triggerDeviceFlow('delivery_window_changed', tokens); }
  async triggerPackageEventChanged(tokens = {}) { return this._triggerDeviceFlow('package_event_changed', tokens); }
  async triggerPackageWeightKnown(tokens = {}) { return this._triggerDeviceFlow('package_weight_known', tokens); }
  async triggerPackageDimensionsKnown(tokens = {}) { return this._triggerDeviceFlow('package_dimensions_known', tokens); }
  async triggerSyncFailed(message = '') { return this._triggerDeviceFlow('sync_failed', { error: String(message || '') }); }
  async triggerLoginExpired() { return this._triggerDeviceFlow('login_expired', {}); }

  _localizeShipmentType(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^parcel$/i.test(raw)) return this.homey.__('shipment.parcel');
    return raw;
  }

  async _packageTokens(parcel = {}) {
    // The Flow image token is the shared "Mijn Bezorging" camera image. It is
    // rendered lazily when Homey actually requests the image, instead of once
    // per parcel on every sync (each render allocates several MB).
    // Never leave the image token empty: fall back to the shared "My Delivery"
    // image if a parcel image cannot be created.
    const packageImage = await this._flowPackageImage(parcel)
      .catch(error => { this.error('[FlowImage] parcel image failed', error?.message || error); return this._ensurePackageCameraImage(); })
      .catch(() => null);
    const status = String(parcel.statusRaw || parcel.latestStatusEvent || parcel.status || localizePackageStatus(this.homey, parcel.status) || '').trim();
    const deliveryDate = parcel.deliveryDate ? this.api.formatDateDMY(parcel.deliveryDate) : '';
    const deliveryWindow = parcel.deliveryWindow || this.api.formatWindow(parcel.deliveryWindowFrom, parcel.deliveryWindowTo) || '';
    const sender = parcel.sender || parcel.title || '';
    const tracking = parcel.barcode || parcel.id || '';
    const statusRaw = String(parcel.statusRaw || parcel.status || status || '');
    const statusEventTime = parcel.statusChangedAt ? this.api.formatDateTime(parcel.statusChangedAt) || String(parcel.statusChangedAt) : '';
    const tokens = {
      id: parcel.id || '', sender, receiver: parcel.receiver || '',
      title: parcel.title || parcel.sender || parcel.barcode || 'PostNL', barcode: parcel.barcode || '', status,
      status_raw: statusRaw,
      status_code: String(parcel.statusCode || ''),
      status_event: String(parcel.latestStatusEvent || statusRaw || ''),
      status_event_time: statusEventTime,
      delivery_date: deliveryDate, delivery_window: deliveryWindow,
      delivery_window_from: parcel.deliveryWindowFrom ? this.api.formatTime(parcel.deliveryWindowFrom) : '',
      delivery_window_to: parcel.deliveryWindowTo ? this.api.formatTime(parcel.deliveryWindowTo) : '',
      delivery_window_type: parcel.deliveryWindowType || '', details_url: parcel.detailsUrl || '', shipment_type: this._localizeShipmentType(parcel.shipmentType),
      delivery_address_type: parcel.deliveryAddressType || '', direction: parcel.direction || '',
      created_at: parcel.createdAt ? this.api.formatDateTime(parcel.createdAt) : '',
      delivered: Boolean(parcel.delivered), shared_from: parcel.sourceDisplayName || '', source_account_id: parcel.sourceAccountId || '',
      weight: String(parcel.weight || ''), weight_kg: Number.isFinite(Number(parcel.weightKg)) ? Number(parcel.weightKg) : 0, dimensions: String(parcel.dimensions || ''),
      dimension_length: Number.isFinite(Number(parcel.dimensionLengthCm)) ? Number(parcel.dimensionLengthCm) : 0, dimension_width: Number.isFinite(Number(parcel.dimensionWidthCm)) ? Number(parcel.dimensionWidthCm) : 0, dimension_height: Number.isFinite(Number(parcel.dimensionHeightCm)) ? Number(parcel.dimensionHeightCm) : 0,
      status_history: JSON.stringify(parcel.statusHistory || []), observation_code: String(parcel.observationCode || ''), canonical_status: String(parcel.canonicalStatus || 'unknown'), pickup: Boolean(parcel.pickup), pickup_point: String(parcel.pickupPoint || ''),
      package_status_text: status, package_window_text: deliveryWindow, package_delivery_date: deliveryDate,
      package_sender: sender, package_tracking: tracking, package_image_available: Boolean(packageImage),
    };
    if (packageImage) tokens.package_image = packageImage;
    return tokens;
  }

  async _mailTokens(letter = {}, count = 1) {
    const image = await this.getLetterImage(letter).catch(() => null);
    const tokens = {
      count: Number(count || 0), id: letter.id || '', title: letter.title || '', sender: letter.sender || '',
      date: letter.deliveryDate ? this.api.formatDate(letter.deliveryDate) : '', unread: Boolean(letter.unread), image_available: Boolean(image),
    };
    if (image) tokens.image = image;
    return tokens;
  }

  // Readable status history for the device tile. The raw JSON (still used for
  // the Flow token) has no spaces to break on, so on the Homey web app it ran
  // off the tile. Newest first, a few recent events, short date/time.
  _formatStatusHistory(history = [], maxEvents = 3) {
    const list = Array.isArray(history) ? history : [];
    const lines = [];
    for (const event of [...list].reverse()) {
      const text = String(event?.raw_status || '').trim();
      if (!text) continue;
      const when = this.api.formatDateTime(event.timestamp) || '';
      const short = when.replace(/^(\d{2}-\d{2})-\d{4},?/, '$1');
      lines.push(short ? `${short} – ${text}` : text);
      if (lines.length >= maxEvents) break;
    }
    if (!lines.length) return '—';
    const value = lines.join('\n');
    return value.length > 300 ? `${value.slice(0, 297)}...` : value;
  }

  _hasDeliveryWindow(parcel = {}) {
    return Boolean(
      String(parcel.deliveryWindow || '').trim()
      || String(parcel.deliveryWindowFrom || '').trim()
      || String(parcel.deliveryWindowTo || '').trim()
    );
  }

  _packageStatusFingerprint(parcel = {}) {
    return String(parcel.statusFingerprint || [
      parcel.statusRaw || parcel.status || '',
      parcel.statusCode || '',
      parcel.statusChangedAt || '',
      parcel.latestStatusEvent || '',
      parcel.deliveryWindow || '',
      parcel.deliveryDate || '',
    ].join('|'));
  }

  async handleSnapshotChanges(previous = {}, current = {}) {
    const previousLiveLetters = Array.isArray(previous.liveLetters) ? previous.liveLetters : (previous.letters || []);
    const todayKey = this._localDateKey();
    const currentLiveLetters = (current.liveLetters || []).filter(item => {
      const key = this._localDateKey(item.deliveryDate);
      return key && key >= todayKey;
    });
    const previousCurrentLetters = previousLiveLetters.filter(item => {
      const key = this._localDateKey(item.deliveryDate);
      return key && key >= todayKey;
    });
    const oldLetterIds = new Set(previousCurrentLetters.map(item => item.id));
    const newLetters = currentLiveLetters.filter(item => !oldLetterIds.has(item.id));
    const packageIdentity = item => String(item?.barcode || item?.id || '').trim();
    const oldPackages = new Map((previous.packages || []).map(item => [packageIdentity(item), item]).filter(([key]) => key));

    // On the first successful sync after install/upgrade, seed a baseline rather
    // than firing every existing PostNL item as if it had just appeared.
    if (this.getStoreValue('flowBaselineInitialized') !== true) {
      await this.setStoreValue('flowBaselineInitialized', true);
      this.log('[FlowTrigger] baseline initialized; existing mail/parcels suppressed once');
      return;
    }

    if (newLetters.length) {
      const newest = [...newLetters].sort((a, b) => new Date(b.deliveryDate || 0) - new Date(a.deliveryDate || 0))[0];
      await this.triggerNewMail(await this._mailTokens(newest, newLetters.length));
    }
    for (const parcel of current.packages || []) {
      const identity = packageIdentity(parcel);
      const old = identity ? oldPackages.get(identity) : null;

      // Historical delivered shipments can reappear in PostNL's account feed
      // after having disappeared from the previous snapshot. Never treat those
      // as a newly-arrived parcel. Only a real active -> delivered transition
      // is allowed to emit the delivery/status Flow events below.
      if (!old && parcel.delivered) {
        this.log('[FlowTrigger] suppressed historical delivered parcel', parcel.barcode || parcel.id || 'unknown');
        continue;
      }

      // Historical delivered parcels never trigger anything; skip token work.
      if (old && old.delivered && parcel.delivered) continue;

      // Tokens (and the parcel image) are only built when a Flow actually fires,
      // once per parcel per sync.
      let tokensPromise = null;
      const getTokens = () => (tokensPromise = tokensPromise || this._packageTokens(parcel));
      if (!old && !parcel.delivered) await this.triggerNewPackage(await getTokens());

      const hasWindow = !parcel.delivered && this._hasDeliveryWindow(parcel);
      const hadWindow = Boolean(old && !old.delivered && this._hasDeliveryWindow(old));
      if (hasWindow && !hadWindow) await this.triggerDeliveryWindowKnown(await getTokens());

      if (old) {
        // A package that was already delivered in the previous snapshot is
        // historical. Enrichment/mapping changes must never retrigger old
        // delivery, event, weight, dimensions or status Flows.
        if (old.delivered && parcel.delivered) continue;

        const oldWindow = old.deliveryWindow || this.api.formatWindow(old.deliveryWindowFrom, old.deliveryWindowTo) || '';
        const newWindow = parcel.deliveryWindow || this.api.formatWindow(parcel.deliveryWindowFrom, parcel.deliveryWindowTo) || '';
        if (newWindow && oldWindow && newWindow !== oldWindow && !parcel.delivered) await this.triggerDeliveryWindowChanged({ ...(await getTokens()), old_delivery_window: oldWindow });
        const oldEvent = String(old.latestStatusEvent || old.statusRaw || old.status || '');
        const newEvent = String(parcel.latestStatusEvent || parcel.statusRaw || parcel.status || '');
        if (newEvent && newEvent !== oldEvent) await this.triggerPackageEventChanged({ ...(await getTokens()), old_event: oldEvent });
        if (!String(old.weight || '').trim() && String(parcel.weight || '').trim()) await this.triggerPackageWeightKnown(await getTokens());
        if (!String(old.dimensions || '').trim() && String(parcel.dimensions || '').trim()) await this.triggerPackageDimensionsKnown(await getTokens());
        if (!old.delivered && parcel.delivered) await this.triggerPackageDelivered(await getTokens());
        if (this._packageStatusFingerprint(old) !== this._packageStatusFingerprint(parcel)) {
          await this.triggerPackageStatusChanged({
            ...(await getTokens()),
            old_status: String(old.statusRaw || localizePackageStatus(this.homey, old.status) || old.status || ''),
          });
        }
      }
    }

    // A parcel can disappear from the account list immediately after delivery.
    // Refresh such a previously active parcel once via Track & Trace so the final
    // official status (for example "Bezorgd") is not missed by the Flow trigger.
    const currentIds = new Set((current.packages || []).map(packageIdentity).filter(Boolean));
    for (const old of oldPackages.values()) {
      if (currentIds.has(packageIdentity(old)) || old.delivered || !old.detailsUrl) continue;
      try {
        const refreshed = await this.api.refreshPackageTracking(old);
        if (this._packageStatusFingerprint(old) !== this._packageStatusFingerprint(refreshed)) {
          const tokens = await this._packageTokens(refreshed);
          const oldEvent = String(old.latestStatusEvent || old.statusRaw || old.status || '');
          const newEvent = String(refreshed.latestStatusEvent || refreshed.statusRaw || refreshed.status || '');
          if (newEvent && newEvent !== oldEvent) await this.triggerPackageEventChanged({ ...tokens, old_event: oldEvent });
          if (!old.delivered && refreshed.delivered) await this.triggerPackageDelivered(tokens);
          if (!String(old.weight || '').trim() && String(refreshed.weight || '').trim()) await this.triggerPackageWeightKnown(tokens);
          if (!String(old.dimensions || '').trim() && String(refreshed.dimensions || '').trim()) await this.triggerPackageDimensionsKnown(tokens);
          await this.triggerPackageStatusChanged({
            ...tokens,
            old_status: String(old.statusRaw || localizePackageStatus(this.homey, old.status) || old.status || ''),
          });
        }
      } catch (error) {
        this.log('Final PostNL status refresh failed', old.barcode || old.id, error.message);
      }
    }
  }


  async _updateGlobalSnapshotTokens(snapshot = {}) {
    const letters = Array.isArray(snapshot.liveLetters) ? snapshot.liveLetters : [];
    const packages = (snapshot.packages || []).filter(item => !item.delivered);
    const newestMail = [...letters].sort((a, b) => new Date(b.deliveryDate || 0) - new Date(a.deliveryDate || 0))[0] || {};
    const activePackage = this._selectActivePackage(snapshot) || {};
    const status = activePackage.id ? (localizePackageStatus(this.homey, activePackage.status) || '') : '';
    const statusRaw = activePackage.id ? String(activePackage.statusRaw || activePackage.latestStatusEvent || activePackage.status || status || '') : '';
    const deliveryDate = activePackage.deliveryDate ? this.api.formatDateDMY(activePackage.deliveryDate) : '';
    const deliveryWindow = activePackage.deliveryWindow || this.api.formatWindow(activePackage.deliveryWindowFrom, activePackage.deliveryWindowTo) || '';
    const dates = [...letters.map(item => item.deliveryDate).filter(Boolean), ...packages.map(item => item.deliveryDate).filter(Boolean)]
      .sort((a, b) => new Date(a) - new Date(b));
    const connected = this.isPostNLConnected();
    await this._flowDriver().updateGlobalTokens(this, {
      mail_expected: letters.length > 0, mail_count: letters.length, mail_id: newestMail.id || '',
      mail_title: newestMail.title || '', mail_sender: newestMail.sender || '',
      mail_date: newestMail.deliveryDate ? this.api.formatDate(newestMail.deliveryDate) : '', mail_unread: Boolean(newestMail.unread),
      package_count: packages.length, package_id: activePackage.id || '', package_sender: activePackage.sender || activePackage.title || '',
      package_receiver: activePackage.receiver || '', package_title: activePackage.title || activePackage.sender || activePackage.barcode || '',
      package_barcode: activePackage.barcode || '', package_status: status, package_status_raw: statusRaw,
      package_status_code: activePackage.statusCode || '', package_status_event: activePackage.latestStatusEvent || statusRaw,
      package_status_event_time: activePackage.statusChangedAt ? (this.api.formatDateTime(activePackage.statusChangedAt) || String(activePackage.statusChangedAt)) : '',
      package_delivery_date: deliveryDate, package_delivery_window: deliveryWindow,
      package_delivery_window_from: activePackage.deliveryWindowFrom ? this.api.formatTime(activePackage.deliveryWindowFrom) : '',
      package_delivery_window_to: activePackage.deliveryWindowTo ? this.api.formatTime(activePackage.deliveryWindowTo) : '',
      package_delivery_window_type: activePackage.deliveryWindowType || '', package_details_url: activePackage.detailsUrl || '',
      package_shipment_type: this._localizeShipmentType(activePackage.shipmentType), package_delivery_address_type: activePackage.deliveryAddressType || '',
      package_direction: activePackage.direction || '', package_created_at: activePackage.createdAt ? this.api.formatDateTime(activePackage.createdAt) : '',
      package_delivered: Boolean(activePackage.delivered), package_shared_from: activePackage.sourceDisplayName || '',
      package_source_account_id: activePackage.sourceAccountId || '', package_tracking: activePackage.barcode || activePackage.id || '',
      package_weight: activePackage.weight || '', package_dimensions: activePackage.dimensions || '',
      next_delivery: dates[0] ? this.api.formatDate(dates[0]) : '',
      connection_status: this.homey.__(connected ? 'status.connected' : 'status.not_connected'),
      last_update: snapshot.updatedAt ? this.api.formatDateTime(snapshot.updatedAt) : '',
      package_image: this._packageCameraImage || null,
      mail_image: this._latestMailImage || null,
    });
  }

  _parseLocalOrZonedParts(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    const localMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})/);
    if (localMatch && !hasZone) {
      const [, year, month, day, hour, minute] = localMatch;
      return {
        date: `${year}-${month}-${day}`,
        minutes: Number(hour) * 60 + Number(minute),
        time: `${hour}:${minute}`,
      };
    }
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.homey.clock.getTimezone(),
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(date);
    const get = type => parts.find(part => part.type === type)?.value || '';
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      minutes: Number(get('hour')) * 60 + Number(get('minute')),
      time: `${get('hour')}:${get('minute')}`,
    };
  }

  _nowLocalParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.homey.clock.getTimezone(),
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const get = type => parts.find(part => part.type === type)?.value || '0';
    const hour = Number(get('hour'));
    const minute = Number(get('minute'));
    const second = Number(get('second'));
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      seconds: (hour * 3600) + (minute * 60) + second,
    };
  }

  // Headline for the delivery card. The PNG font only covers Latin text, so
  // the card falls back to English for languages it cannot draw (ru/ko/ar or
  // missing accents); everything else on screen stays in the user's language.
  _deliveryHeadline(parcel = {}, forImage = false) {
    const fromParts = this._parseLocalOrZonedParts(parcel.deliveryWindowFrom);
    const toParts = this._parseLocalOrZonedParts(parcel.deliveryWindowTo);
    const dateKey = fromParts?.date || this._localDateKey(parcel.deliveryDate);
    const todayKey = this._localDateKey();
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowKey = this._localDateKey(tomorrow);
    const english = {
      today: 'Today between __from__ and __to__', tomorrow: 'Tomorrow between __from__ and __to__',
      date: '__date__ between __from__ and __to__', on_the_way: 'Parcel on the way',
    };
    const fill = (template, values) => template.replace(/__(\w+)__/g, (_, k) => values[k] ?? '');
    const build = useEnglish => {
      const t = (key, values = {}) => (useEnglish ? fill(english[key], values) : this.homey.__(`headline.${key}`, values));
      const formatDate = value => (useEnglish
        ? new Intl.DateTimeFormat('en-GB', { timeZone: this.homey.clock.getTimezone(), day: 'numeric', month: 'long' }).format(new Date(value))
        : this.api.formatDate(value));
      if (fromParts?.time && toParts?.time) {
        const values = { from: fromParts.time, to: toParts.time };
        if (dateKey === todayKey) return t('today', values);
        if (dateKey === tomorrowKey) return t('tomorrow', values);
        return t('date', { ...values, date: parcel.deliveryDate ? formatDate(parcel.deliveryDate) : dateKey });
      }
      if (parcel.deliveryWindow) return parcel.deliveryWindow;
      if (parcel.deliveryDate) return formatDate(parcel.deliveryDate);
      return t('on_the_way');
    };
    const localized = build(false);
    if (!forImage) return localized;
    const drawable = localized.replace(/[\u2018\u2019]/g, "'");
    return canRenderText(drawable, 'bold36') ? drawable : build(true);
  }

  // Text for the "no parcel on the way" card, with the same font fallback.
  _noParcelLabel() {
    const localized = this.homey.__('image.no_parcel').replace(/[\u2018\u2019]/g, "'");
    return canRenderText(localized, 'bold36') ? localized : 'There is currently no parcel on the way';
  }


  _selectActivePackage(snapshot = this.snapshot) {
    return [...((snapshot && snapshot.packages) || [])]
      .filter(item => !item.delivered)
      .sort((a, b) => {
        const left = Date.parse(a.deliveryWindowFrom || a.deliveryDate || a.createdAt || '') || Number.MAX_SAFE_INTEGER;
        const right = Date.parse(b.deliveryWindowFrom || b.deliveryDate || b.createdAt || '') || Number.MAX_SAFE_INTEGER;
        return left - right;
      })[0] || null;
  }

  async _ensurePackageCameraImage() {
    if (this._packageCameraImage) return this._packageCameraImage;
    this._packageCameraImage = await this.homey.images.createImage();
    this._packageCameraImage.setStream(async stream => {
      await this._refreshPackageImageBuffer(false);
      const buffer = this._packageImageBuffer;
      if (!buffer?.length) throw new Error('PostNL delivery PNG buffer is empty');
      stream.contentType = 'image/png';
      stream.filename = 'postnl-my-delivery.png';
      stream.end(buffer);
      return stream;
    });
    await this.setCameraImage('latest_package', this.homey.__('camera.my_delivery'), this._packageCameraImage);
    return this._packageCameraImage;
  }

  _startPackageImageRefresh() {
    // Delivery PNG rendering uses several multi-megabyte RGBA buffers. Rebuilding
    // it every 15 seconds caused unnecessary allocation churn and Homey memory
    // warnings. applySnapshot() already refreshes it whenever PostNL data changes.
    if (this._packageImageTimer) this.homey.clearInterval(this._packageImageTimer);
    this._packageImageTimer = null;
  }

  async _refreshPackageImageBuffer(force = false, parcel = undefined) {
    const activePackage = parcel === undefined ? (this._activePackageForImage || this._selectActivePackage()) : parcel;
    this._activePackageForImage = activePackage || null;
    const language = appLanguage(this.homey);
    if (!activePackage) {
      const key = `none:${language}`;
      if (!force && this._packageImageKey === key && this._packageImageBuffer?.length) return this._packageImageBuffer;
      this._packageImageBuffer = renderNoPackageCard({ label: this._noParcelLabel(), vanPng: loadDeliveryVan() });
      this._packageImageKey = key;
      return this._packageImageBuffer;
    }

    const { key, opts } = this._deliveryCardOptions(activePackage, language);
    if (!force && this._packageImageKey === key && this._packageImageBuffer?.length) return this._packageImageBuffer;
    this._packageImageBuffer = renderDeliveryCard(opts);
    this._packageImageKey = key;
    return this._packageImageBuffer;
  }

  // Everything drawn on the delivery card for one specific parcel, plus a cache
  // key that changes whenever something visible changes.
  _deliveryCardOptions(activePackage, language = 'nl') {
    const from = this._parseLocalOrZonedParts(activePackage.deliveryWindowFrom);
    const to = this._parseLocalOrZonedParts(activePackage.deliveryWindowTo);
    let progress = 0;
    let windowStartPct = 0.25;
    let windowEndPct = 0.75;
    let timelineStart = '';
    let timelineMid = '';
    let timelineEnd = '';
    if (from && to) {
      const displayStart = from.minutes - 60;
      const displayEnd = to.minutes + 60;
      const spanMinutes = Math.max(1, displayEnd - displayStart);
      windowStartPct = (from.minutes - displayStart) / spanMinutes;
      windowEndPct = (to.minutes - displayStart) / spanMinutes;
      timelineStart = hhmm(displayStart);
      timelineMid = hhmm(Math.round((displayStart + displayEnd) / 2));
      timelineEnd = hhmm(displayEnd);
      const now = this._nowLocalParts();
      if (now.date < from.date) progress = 0;
      else if (now.date > from.date) progress = 1;
      else {
        const startSeconds = displayStart * 60;
        const endSeconds = displayEnd * 60;
        progress = Math.max(0, Math.min(1, (now.seconds - startSeconds) / Math.max(1, endSeconds - startSeconds)));
      }
    }

    const status = String(activePackage.statusRaw || activePackage.latestStatusEvent || activePackage.status || localizePackageStatus(this.homey, activePackage.status) || '').trim();
    const sender = activePackage.sender || activePackage.title || activePackage.sourceDisplayName || 'PostNL';
    const tracking = activePackage.barcode || activePackage.id || '';
    const headline = this._deliveryHeadline(activePackage, true);
    // Only re-render when something visible changed (progress in 1% steps).
    const key = JSON.stringify([sender, status, headline, tracking, Math.round(progress * 100), windowStartPct, windowEndPct, timelineStart, timelineMid, timelineEnd]);
    return {
      key,
      opts: {
        sender, status, headline, tracking, progress, windowStartPct, windowEndPct,
        timelineStart, timelineMid, timelineEnd, vanPng: loadDeliveryVan(),
      },
    };
  }

  // Image token for parcel Flows. Homey only shows the image reliably when it
  // is the device's registered "My Delivery" camera image (separately created
  // images showed a Homey logo or "Missing token value" in 1.2.11/1.2.12).
  // Right before the trigger, that image is frozen on this exact parcel and
  // status, so a notification never shows the previous status.
  async _flowPackageImage(parcel) {
    const image = await this._ensurePackageCameraImage();
    // Delivered parcels never get a new image: the token keeps the current
    // My Delivery image (next active parcel or "no parcel on the way").
    if (parcel?.delivered) return image;
    this._activePackageForImage = parcel || null;
    await this._refreshPackageImageBuffer(true, parcel || null);
    if (image?.update) await image.update().catch(() => {});
    return image;
  }

  _packageImageKeyFor(parcel) {
    const language = appLanguage(this.homey);
    return parcel ? this._deliveryCardOptions(parcel, language).key : `none:${language}`;
  }

  async getPackageDeliveryImage(parcel = null) {
    const image = await this._ensurePackageCameraImage();
    await this._refreshPackageImageBuffer(false, parcel || this._selectActivePackage());
    return image;
  }

  async getLetterImage(letter) {
    if (!letter?.imageData || !String(letter.imageData).startsWith('data:')) return null;
    const cacheKey = `${letter.id || 'mail'}:${letter.imageData.length}`;
    if (this._letterImageCache.has(cacheKey)) return this._letterImageCache.get(cacheKey);
    const dataUrl = String(letter.imageData);
    const comma = dataUrl.indexOf(',');
    const header = comma > 0 ? dataUrl.slice(0, comma) : '';
    const typeMatch = header.match(/^data:([^;]+);base64$/);
    if (!typeMatch || comma + 1 >= dataUrl.length) return null;
    const contentType = typeMatch[1] || 'image/jpeg';
    // Keep only the base64 string (already held in the snapshot) and decode it
    // when Homey requests the image. The previous build kept a second, decoded
    // Buffer per scan alive in the image cache. The regex over the full
    // multi-megabyte data URL is also avoided.
    const image = await this.homey.images.createImage();
    image.setStream(async stream => {
      stream.contentType = contentType;
      stream.filename = `postnl-${String(letter.id || 'mail').replace(/[^a-zA-Z0-9_-]/g, '_')}.jpg`;
      stream.end(Buffer.from(dataUrl.slice(comma + 1), 'base64'));
      return stream;
    });
    this._letterImageCache.set(cacheKey, image);
    if (this._letterImageCache.size > 6) this._letterImageCache.delete(this._letterImageCache.keys().next().value);
    return image;
  }


  _pruneLetterImageCache(letters = []) {
    const ids = new Set((letters || []).map(item => String(item?.id || 'mail')));
    for (const key of this._letterImageCache.keys()) {
      if (String(key).startsWith('no-mail-placeholder:')) continue;
      const id = String(key).split(':')[0];
      if (!ids.has(id)) this._letterImageCache.delete(key);
    }
    while (this._letterImageCache.size > 6) this._letterImageCache.delete(this._letterImageCache.keys().next().value);
  }

  async getNoMailPlaceholderImage() {
    const language = appLanguage(this.homey);
    const cacheKey = `no-mail-placeholder:${language}`;
    if (this._letterImageCache.has(cacheKey)) return this._letterImageCache.get(cacheKey);

    const assetFor = code => path.join(__dirname, '..', '..', 'assets', `no-mail-${code}.png`);
    const buffer = await fs.promises.readFile(assetFor(language)).catch(() => fs.promises.readFile(assetFor('en')));
    if (!buffer?.length) throw new Error('PostNL fallback image is empty');

    const image = await this.homey.images.createImage();
    image.setStream(async stream => {
      stream.contentType = 'image/png';
      stream.filename = `postnl-no-mail-${language}.png`;
      stream.end(buffer);
      return stream;
    });
    this._letterImageCache.set(cacheKey, image);
    return image;
  }

  async _imageFromFile(cache, cacheKey, filePath, contentType, filename) {
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const buffer = await fs.promises.readFile(filePath);
    if (!buffer?.length) throw new Error(`PostNL image is empty: ${filename}`);
    const image = await this.homey.images.createImage();
    image.setStream(async stream => {
      stream.contentType = contentType;
      stream.filename = filename;
      stream.end(buffer);
      return stream;
    });
    cache.set(cacheKey, image);
    return image;
  }

  async getPackageVanImage() {
    return this.getPackageDeliveryImage(this._selectActivePackage());
  }

  async getNoPackagePlaceholderImage() {
    const language = appLanguage(this.homey);
    const cacheKey = `no-package:${language}`;
    if (this._packageImageCache.has(cacheKey)) return this._packageImageCache.get(cacheKey);
    const buffer = renderNoPackageCard({ label: this._noParcelLabel(), vanPng: loadDeliveryVan() });
    const image = await this.homey.images.createImage();
    image.setStream(async stream => {
      stream.contentType = 'image/png';
      stream.filename = `postnl-no-package-${language}.png`;
      stream.end(buffer);
      return stream;
    });
    this._packageImageCache.set(cacheKey, image);
    return image;
  }

  _localDateKey(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.homey.clock.getTimezone(), year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = type => parts.find(part => part.type === type)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  }

  async applySnapshot(snapshot = {}, error = null) {
    // Only mail currently returned by PostNL drives device capabilities and images.
    const letters = Array.isArray(snapshot.liveLetters) ? snapshot.liveLetters : [];
    const packages = (snapshot.packages || []).filter(item => !item.delivered);
    const todayKey = this._localDateKey();
    const currentMail = letters.filter(item => {
      const key = this._localDateKey(item.deliveryDate);
      return key && key >= todayKey;
    });
    const mailDates = currentMail.map(item => item.deliveryDate).filter(Boolean);
    const packageDates = packages.map(item => item.deliveryDate).filter(Boolean).filter(value => this._localDateKey(value) >= todayKey);
    const dates = [...mailDates, ...packageDates].sort((a, b) => new Date(a) - new Date(b));
    const nextDelivery = dates[0] ? this.api.formatDate(dates[0]) : '—';
    const nextPackage = [...packages]
      .filter(item => item.deliveryDate || item.deliveryWindowFrom || item.deliveryWindowTo)
      .sort((a, b) => {
        const left = Date.parse(a.deliveryWindowFrom || a.deliveryDate || a.createdAt || '') || Number.MAX_SAFE_INTEGER;
        const right = Date.parse(b.deliveryWindowFrom || b.deliveryDate || b.createdAt || '') || Number.MAX_SAFE_INTEGER;
        return left - right;
      })[0] || null;
    const packageDeliveryDate = nextPackage?.deliveryDate || nextPackage?.deliveryWindowFrom || nextPackage?.deliveryWindowTo || null;
    const packageDeliveryWindow = nextPackage?.deliveryWindow || this.api.formatWindow(nextPackage?.deliveryWindowFrom, nextPackage?.deliveryWindowTo) || '';
    const updated = snapshot.updatedAt
      ? new Intl.DateTimeFormat(intlLocale(this.homey), { timeZone: this.homey.clock.getTimezone(), dateStyle: 'short', timeStyle: 'short' }).format(new Date(snapshot.updatedAt))
      : '—';
    const connected = this.isPostNLConnected();
    const officialPackageStatus = nextPackage
      ? String(nextPackage.statusRaw || nextPackage.latestStatusEvent || localizePackageStatus(this.homey, nextPackage.status) || nextPackage.status || '')
      : '—';
    const packageSender = nextPackage ? String(nextPackage.sender || nextPackage.title || nextPackage.sourceDisplayName || '—') : '—';
    const packageReceiver = nextPackage ? String(nextPackage.receiver || '—') : '—';
    const packageTracking = nextPackage ? String(nextPackage.barcode || nextPackage.id || '—') : '—';
    const packageEvent = nextPackage ? String(nextPackage.latestStatusEvent || nextPackage.statusRaw || localizePackageStatus(this.homey, nextPackage.status) || nextPackage.status || '—') : '—';
    const packageStatusTime = nextPackage?.statusChangedAt ? (this.api.formatDateTime(nextPackage.statusChangedAt) || String(nextPackage.statusChangedAt)) : '—';
    const values = {
      postnl_mail_expected: currentMail.length > 0,
      postnl_mail_count: currentMail.length,
      postnl_package_count: packages.length,
      postnl_next_delivery: nextDelivery,
      postnl_delivery_date: packageDeliveryDate ? this.api.formatDateDMY(packageDeliveryDate) : '—',
      postnl_delivery_window: packageDeliveryWindow || '—',
      postnl_package_status: officialPackageStatus,
      postnl_package_sender: packageSender,
      postnl_package_receiver: packageReceiver,
      postnl_package_tracking: packageTracking,
      postnl_package_event: packageEvent,
      postnl_package_status_time: packageStatusTime,
      postnl_package_delivered: Boolean(nextPackage?.delivered),
      postnl_package_shipment_type: nextPackage ? (this._localizeShipmentType(nextPackage.shipmentType) || '—') : '—',
      postnl_package_weight: nextPackage?.weight || '—',
      postnl_package_weight_kg: typeof nextPackage?.weightKg === 'number' && Number.isFinite(nextPackage.weightKg) ? nextPackage.weightKg : null,
      postnl_package_dimensions: nextPackage?.dimensions || '—',
      postnl_package_length: typeof nextPackage?.dimensionLengthCm === 'number' && Number.isFinite(nextPackage.dimensionLengthCm) ? nextPackage.dimensionLengthCm : null,
      postnl_package_width: typeof nextPackage?.dimensionWidthCm === 'number' && Number.isFinite(nextPackage.dimensionWidthCm) ? nextPackage.dimensionWidthCm : null,
      postnl_package_height: typeof nextPackage?.dimensionHeightCm === 'number' && Number.isFinite(nextPackage.dimensionHeightCm) ? nextPackage.dimensionHeightCm : null,
      postnl_package_status_history: this._formatStatusHistory(nextPackage?.statusHistory),
      postnl_package_observation_code: nextPackage?.observationCode || '—',
      postnl_package_canonical_status: nextPackage?.canonicalStatus || 'unknown',
      postnl_package_pickup: Boolean(nextPackage?.pickup),
      postnl_package_pickup_point: nextPackage?.pickupPoint || '—',
      postnl_status: this.homey.__(connected ? 'status.connected' : 'status.not_connected'),
      postnl_last_update: updated,
    };
    for (const [capability, value] of Object.entries(values)) if (this.hasCapability(capability)) await this.setCapabilityValue(capability, value).catch(this.error);

    const language = appLanguage(this.homey);
    const imageTitle = this.homey.__('camera.latest_mail');
    const latestWithImage = [...currentMail]
      .sort((a, b) => new Date(b.deliveryDate || 0) - new Date(a.deliveryDate || 0))
      .find(item => item?.imageData);
    if (latestWithImage && latestWithImage.id !== this._latestMailImageId) {
      const image = await this.getLetterImage(latestWithImage).catch(() => null);
      if (image) {
        await this.setCameraImage('latest_mail_item', imageTitle, image);
        this._latestMailImageId = latestWithImage.id;
        this._latestMailImage = image;
      }
    }
    if (!latestWithImage) {
      const placeholderId = `__no_mail__:${language}`;
      if (this._latestMailImageId !== placeholderId) {
        const image = await this.getNoMailPlaceholderImage().catch(() => null);
        if (image) {
          await this.setCameraImage('latest_mail_item', imageTitle, image);
          this._latestMailImageId = placeholderId;
          this._latestMailImage = image;
        }
      }
    }
    const activePackage = this._selectActivePackage(snapshot);
    this._activePackageForImage = activePackage;
    await this._ensurePackageCameraImage().catch(this.error);
    // Render on demand (camera stream) instead of on every sync. Only drop the
    // cached PNG (and tell Homey) when what should be shown actually changed.
    const wantedKey = this._packageImageKeyFor(activePackage);
    if (this._packageImageKey !== null && this._packageImageKey !== wantedKey) {
      this._packageImageKey = null;
      this._packageImageBuffer = null;
      if (this._packageCameraImage?.update) await this._packageCameraImage.update().catch(this.error);
    }
    await this._updateGlobalSnapshotTokens(snapshot).catch(error => this.error('[GlobalToken] snapshot update failed', error));


    if (error) await this.setUnavailable(error.message).catch(this.error);
    else await this.setAvailable().catch(this.error);
  }

  isMailExpected() { return Boolean(this.getCapabilityValue('postnl_mail_expected')); }
  hasPackagesUnderway() { return Number(this.getCapabilityValue('postnl_package_count') || 0) > 0; }
  hasDeliveryWindowKnown() { return (this.snapshot.packages || []).some(parcel => !parcel.delivered && this._hasDeliveryWindow(parcel)); }
  // Connected = signed in and the latest sync succeeded.
  isPostNLConnected() { return Boolean(this.api && this.api.hasCredentials() && !this._lastSyncError); }
  currentPackageHasWeight() { const parcel = this._selectActivePackage(); return Boolean(parcel && String(parcel.weight || '').trim()); }
  currentPackageHasDimensions() { const parcel = this._selectActivePackage(); return Boolean(parcel && String(parcel.dimensions || '').trim()); }
  currentPackageStatusIs(expected = '') {
    const parcel = this._selectActivePackage();
    if (!parcel) return false;
    const actual = String(parcel.statusRaw || parcel.latestStatusEvent || localizePackageStatus(this.homey, parcel.status) || parcel.status || '').trim().toLocaleLowerCase();
    return actual === String(expected || '').trim().toLocaleLowerCase();
  }

  getWidgetData() {
    return {
      authenticated: this.api.hasCredentials(),
      // My Post is live-only; no local mail history is exposed or retained.
      letters: (this.snapshot.liveLetters || []).slice(0, 60),
      liveLetters: (this.snapshot.liveLetters || []).slice(0, 60),
      packages: (this.snapshot.packages || []).slice(0, 40),
      updatedAt: this.snapshot.updatedAt || null, mailApiStatus: this.snapshot.mailApiStatus || 'unknown', mailApiError: this.snapshot.mailApiError || null,
    };
  }
}

module.exports = PostNLDevice;
