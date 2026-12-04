import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  Package, Plus, Trash2, Edit2, X, MapPin, Upload,
  ClipboardList, Truck, AlertTriangle, ChevronDown, ChevronUp, ShoppingCart, History, Box, ArrowLeftRight, Search,
  TrendingUp, TrendingDown, ChevronLeft, ChevronRight, Tag, User, Settings, GripVertical, ArrowUpDown, Check, Flag, Bot,
  AlertCircle, Clock, CheckCircle2, Layers,
} from 'lucide-react';
import { db } from './supabaseClient';
import toast from 'react-hot-toast';
import Papa from 'papaparse';
import { isoWeekLabel } from './isoWeek';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
} from 'recharts';

const BRAND = '#E85018';
const CHART_TICK_STYLE = { fontSize: 11, fill: '#94a3b8' };

// ── Constants ──────────────────────────────────────────────────────────────────

const STATUS_CONFIG = {
  no_stock:  { label: 'No Stock',              bg: 'bg-red-100',   text: 'text-red-700',   border: 'border-red-200',   dot: 'bg-red-500'   },
  low_stock: { label: 'Low Stock',              bg: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-200', dot: 'bg-amber-400' },
  order_moq: { label: 'Order if MOQ Required',  bg: 'bg-purple-100',text: 'text-purple-700',border: 'border-purple-200',dot: 'bg-purple-500'},
  in_stock:  { label: 'In Stock',               bg: 'bg-green-100', text: 'text-green-700', border: 'border-green-200', dot: 'bg-green-500' },
};

// ── Date helpers ──────────────────────────────────────────────────────────────

function daysAgo(dateStr) {
  if (!dateStr) return null;
  const then = new Date(dateStr.slice(0, 10) + 'T00:00:00');
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((today - then) / 86400000);
}

function relativeDayLabel(days) {
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days}d ago`;
}

// Pack-style units carry their own count (e.g. "12-pack") -- without a
// separator, "2 12-pack" reads as one ambiguous number. An "x" makes it
// "2 x 12-pack": two of the 12-packs. Weight/volume/simple units (kg, g,
// L, units, carton, box, bunch...) don't start with a digit and are left
// exactly as they were.
function isPackUnit(unit) {
  return !!unit && /^\d/.test(unit.trim());
}

function formatQty(value, unit) {
  if (!unit) return String(value);
  return isPackUnit(unit) ? `${value} x ${unit}` : `${value} ${unit}`;
}

function trimNum(n) {
  // 3dp, not 2 -- a gram value divided by 1000 for kg display is exact to
  // 3 decimals (grams are whole numbers), and 2dp would round e.g. 3g/1000
  // = 0.003kg down to "0", erasing the very quantity being shown.
  return n % 1 === 0 ? String(n) : n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

// Order quantities read better in kg/L than in raw g/ml once they get
// into the thousands -- purely a display choice, doesn't touch what's
// actually stored (still g/ml, so R-Recipe/Crystal Ball math is unaffected).
//
// The scale (kg vs g) is chosen from the item's par/reference qty, not
// from whatever value is being formatted -- an item's natural unit
// shouldn't flicker between kg and g just because this week's order or
// on-hand count happens to dip under 1000, and (more importantly) a
// value that's *wrong* because it was mistakenly entered in the other
// unit stays small/wrong, which would otherwise keep hiding the very
// mismatch this is meant to surface.
function humanScale(basisValue, unit) {
  if (basisValue != null && (unit === 'g' || unit === 'ml') && Math.abs(basisValue) >= 1000) {
    return { divisor: 1000, unit: unit === 'g' ? 'kg' : 'L' };
  }
  return { divisor: 1, unit };
}

function humanQtyParts(value, unit, basisValue = value) {
  const scale = humanScale(basisValue, unit);
  if (value == null) return { value, unit: scale.unit };
  return { value: scale.divisor === 1 ? value : trimNum(value / scale.divisor), unit: scale.unit };
}

function formatQtyHuman(value, unit, basisValue = value) {
  if (value == null) return formatQty(value, unit);
  const p = humanQtyParts(value, unit, basisValue);
  return formatQty(p.value, p.unit);
}

// Items ordered by the tray/box (item.order_pack_label set, e.g. "tray")
// display and edit as a pack count in Stocktake/Ordering/Transfers --
// item.pack_size is already "grams (or ml) in one tray/box", so the pack
// count is just qty / pack_size. The underlying stored value never
// changes: still grams/ml throughout, so R-Recipe, Crystal Ball, order
// history and Insights are all completely unaffected by this -- it's a
// display+edit convenience layered on top for the ordering workflow only.
function usesOrderPack(item) {
  return !!item?.order_pack_label && Number(item?.pack_size) > 0;
}

function orderPackCount(value, item) {
  return (Number(value) || 0) / Number(item.pack_size);
}

function formatOrderQty(value, item, referenceQty = value) {
  if (value == null) return formatQtyHuman(value, item?.uom, referenceQty);
  if (usesOrderPack(item)) {
    const n = orderPackCount(value, item);
    return `${trimNum(n)} ${item.order_pack_label}${Math.abs(n) === 1 ? '' : 's'}`;
  }
  return formatQtyHuman(value, item?.uom, referenceQty);
}

// Agent View's purchasable-unit resolution -- same usesOrderPack/
// orderPackCount math as the human-facing formatOrderQty above, but
// returns a plain rounded-up integer + explicit unit rather than a
// formatted string, since a browser agent needs "3 carton" not "2.4
// cartons of Milk". Rounds up so the agent never under-orders.
function resolveOrderQty(value, item) {
  const raw = value ?? 0;
  if (usesOrderPack(item)) {
    return { qty: Math.max(1, Math.ceil(orderPackCount(raw, item))), unit: item.order_pack_label };
  }
  return { qty: Math.max(1, Math.ceil(raw)), unit: item.uom || 'unit' };
}

// Prefers a still-live "ordered today, not yet archived" flag over the
// archived history, since the archive won't have today's entry until the
// midnight job runs. Returns { label, days, never } so callers can both
// display and color-code by staleness (used on Stocktake and Insights).
function lastOrderedInfo(row, lastOrderedByKey) {
  if (row.ordered && row.ordered_at) {
    const days = daysAgo(row.ordered_at);
    return { label: `Last ordered ${relativeDayLabel(days)}`, days, never: false };
  }
  const lastDate = lastOrderedByKey[`${row.item_id}:${row.location_id}`];
  // Not "never" as in a red flag -- just an item that hasn't been through
  // an R-Stock order cycle yet (e.g. newly added, or from before this
  // module existed). Nothing to act on, so it's shown neutral, not stale.
  if (!lastDate) return { label: 'N/A', days: null, never: true };
  const days = daysAgo(lastDate);
  return { label: `Last ordered ${relativeDayLabel(days)}`, days, never: false };
}

// Traffic-light scheme matching STATUS_CONFIG's bg/text/dot convention,
// so the same at-a-glance scanning works for "when was this last
// ordered" as already works for stock status. "fresh" is genuinely
// green (a real positive signal) rather than gray, which used to make
// it indistinguishable from "N/A" -- both just blended into the rest
// of the row's gray text. Five tones, day-by-day at the fresh end
// where the difference actually matters (today/yesterday vs. two days
// ago), then widening out: still green either way, just a shade
// softer by day 2, amber from day 3, red from a week.
const LAST_ORDERED_TONE_CLASSES = {
  fresh:    { bg: 'bg-green-50', text: 'text-green-700', dot: 'bg-green-600' },
  fresh2:   { bg: 'bg-green-50', text: 'text-green-500', dot: 'bg-green-400' },
  warn:     { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  stale:    { bg: 'bg-red-50',   text: 'text-red-600',   dot: 'bg-red-500'   },
  neutral:  { bg: 'bg-gray-50',  text: 'text-gray-400',  dot: 'bg-gray-300'  },
};

function lastOrderedTone(info) {
  if (info.never) return 'neutral';
  if (info.days >= 7) return 'stale';
  if (info.days >= 3) return 'warn';
  if (info.days >= 2) return 'fresh2';
  return 'fresh';
}

function formatHistoryDate(dateStr) {
  const days = daysAgo(dateStr);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(dateStr.slice(0, 10) + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
}

// ── Shared bits ───────────────────────────────────────────────────────────────

function EmptyState({ Icon, title, hint }) {
  return (
    <div className="text-center py-16">
      <div className="w-14 h-14 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-4">
        <Icon size={24} className="text-gray-400" />
      </div>
      <p className="text-sm font-medium text-gray-700">{title}</p>
      {hint && <p className="text-xs text-gray-400 mt-1">{hint}</p>}
    </div>
  );
}

function LocationSwitcher({ locations, selectedLocationId, onSelectLocation }) {
  if (locations.length <= 1) return null;
  return (
    <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-xl w-fit flex-wrap">
      {locations.map(loc => (
        <button
          key={loc.id}
          onClick={() => onSelectLocation(loc.id)}
          className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${selectedLocationId === loc.id ? 'bg-white text-gray-900 shadow-soft' : 'text-gray-500 hover:text-gray-700'}`}
        >
          {loc.name}
        </button>
      ))}
    </div>
  );
}

// Supplier (default) vs Category grouping — shared by Stocktake and
// Ordering, which both group their worklist the same two ways.
function GroupBySwitcher({ value, onChange }) {
  return (
    <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-xl w-fit">
      {[['supplier', 'Supplier'], ['category', 'Category']].map(([key, label]) => (
        <button
          key={key}
          onClick={() => onChange(key)}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${value === key ? 'tab-active' : 'tab-inactive'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

// Multi-select category filter — a checkbox list in a portal-positioned
// dropdown (same escape-overflow pattern as StatusDropdown) rather than a
// native <select multiple>, which needs ctrl/cmd-click and is a poor fit
// for a handful of short codes.
function CategoryFilterMultiSelect({ value, onChange, categories }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    function handleClick(e) {
      if (btnRef.current?.contains(e.target)) return;
      if (menuRef.current?.contains(e.target)) return;
      setOpen(false);
    }
    function handleDismiss() { setOpen(false); }
    document.addEventListener('mousedown', handleClick);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [open]);

  if (categories.length === 0) return null;

  function toggle() {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setCoords({ top: rect.bottom + 6, left: rect.left });
    }
    setOpen(o => !o);
  }

  function toggleCategory(c) {
    onChange(value.includes(c) ? value.filter(x => x !== c) : [...value, c]);
  }

  const label = value.length === 0 ? 'All categories' : value.length === 1 ? value[0] : `${value.length} categories`;

  return (
    <>
      <button
        ref={btnRef}
        onClick={toggle}
        className={`input-base bg-white w-auto py-1.5 text-sm flex items-center gap-1.5 ${value.length > 0 ? 'font-medium' : 'text-gray-500'}`}
        style={value.length > 0 ? { borderColor: 'color-mix(in srgb, var(--primary) 40%, white)', color: 'var(--primary-dk)' } : undefined}
      >
        {label}
        <ChevronDown size={13} className="opacity-60" />
      </button>
      {open && coords && createPortal(
        <div
          ref={menuRef}
          style={{ position: 'fixed', top: coords.top, left: coords.left }}
          className="bg-white rounded-xl shadow-elevated border border-gray-100 z-50 overflow-hidden min-w-[180px] animate-fade-in"
        >
          <div className="max-h-64 overflow-y-auto py-1">
            {categories.map(c => (
              <label
                key={c}
                className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={value.includes(c)}
                  onChange={() => toggleCategory(c)}
                  className="w-3.5 h-3.5 rounded border-gray-300"
                  style={{ accentColor: 'var(--primary)' }}
                />
                {c}
              </label>
            ))}
          </div>
          {value.length > 0 && (
            <button
              onClick={() => onChange([])}
              className="w-full text-left px-3 py-2 text-xs text-gray-400 hover:text-gray-600 border-t border-gray-100"
            >
              Clear
            </button>
          )}
        </div>,
        document.body
      )}
    </>
  );
}

// "My Suppliers" — a convenience filter, not access control. Toggles
// whether the current tab's supplier groups are narrowed down to just
// the ones assigned (via SupplierAssignmentsModal) to the logged-in
// user. Disabled with a hint when they have no assignments yet.
// A single, dedicated way to cut straight to what staff have flagged --
// previously the only way to find them was to scroll the whole grouped
// list looking for the (differently-coloured) flag badge on each row.
function FlaggedOnlyToggle({ active, onToggle, count }) {
  if (count === 0 && !active) return null;
  return (
    <button
      onClick={onToggle}
      title="Show only items staff have flagged as running low or urgent"
      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-all ${active ? 'bg-rose-600 text-white' : 'bg-rose-50 text-rose-700 hover:bg-rose-100'}`}
    >
      <Flag size={13} />
      Flagged{count > 0 ? ` (${count})` : ''}
    </button>
  );
}

function MySuppliersToggle({ active, onToggle, hasAssignments, onManage }) {
  return (
    <div className="flex items-center gap-1.5">
      <button
        onClick={onToggle}
        disabled={!hasAssignments}
        title={hasAssignments ? 'Show only the suppliers assigned to you' : 'No suppliers assigned to you yet — click the gear to set that up'}
        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium transition-all disabled:opacity-40 disabled:cursor-not-allowed ${active ? 'tab-active' : 'bg-gray-100 tab-inactive'}`}
      >
        <User size={13} />
        My Suppliers
      </button>
      <button
        onClick={onManage}
        title="Assign suppliers to team members"
        className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
      >
        <Settings size={14} />
      </button>
    </div>
  );
}

function SupplierAssignmentsModal({ suppliers, assignments, orgMembers, orgId, onClose, onSaved }) {
  const [draft, setDraft] = useState(() => {
    const initial = {};
    for (const a of assignments) initial[a.supplier] = a.user_id;
    return initial;
  });
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      const original = {};
      for (const a of assignments) original[a.supplier] = a.user_id;

      await Promise.all(suppliers.map(supplier => {
        const was = original[supplier] || null;
        const now = draft[supplier] || null;
        if (was === now) return null;
        return now
          ? db.setSupplierAssignment(orgId, supplier, now)
          : db.removeSupplierAssignment(orgId, supplier);
      }));

      toast.success('Supplier assignments saved');
      onSaved();
      onClose();
    } catch (err) {
      toast.error('Failed to save assignments: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Supplier Assignments" onClose={onClose} maxWidth="max-w-md">
      <div className="space-y-4">
        <p className="text-xs text-gray-500">
          Assign each supplier to whoever orders it. Anyone can still see every supplier — this just powers the "My Suppliers" filter.
        </p>
        {suppliers.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-6">No suppliers in the catalog yet.</p>
        ) : (
          <div className="space-y-2">
            {suppliers.map(supplier => (
              <div key={supplier} className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium text-gray-800 truncate">{supplier}</span>
                <select
                  value={draft[supplier] || ''}
                  onChange={e => setDraft(d => ({ ...d, [supplier]: e.target.value || null }))}
                  className="input-base bg-white w-auto py-1.5 text-sm flex-shrink-0"
                >
                  <option value="">Unassigned</option>
                  {orgMembers.map(m => (
                    <option key={m.user_id} value={m.user_id}>{m.email}</option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-2 pt-2">
          <button onClick={save} disabled={saving || suppliers.length === 0} className="btn-primary flex-1">
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button onClick={onClose} className="btn-secondary">Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

const ORDER_CHANNEL_OPTIONS = [
  { value: 'portal', label: 'Portal' },
  { value: 'email', label: 'Email' },
  { value: 'phone', label: 'Phone' },
];

// Classifies each supplier as portal/email/phone (+ optional portal name
// and a search URL template) for the Ordering page's Agent View -- a
// browser agent only gets pointed at "portal" suppliers by default.
// Defaults to 'email' everywhere (see supplier_metadata migration), so an
// unclassified supplier stays out of the agent-orderable list rather than
// silently showing up in it.
//
// confirmationEmailMatch is independent of order_channel -- it's a
// substring checked against the From header of mail landing in
// hello@itsrecess.com.au (by the check-order-confirmations Edge
// Function), so the Order Status tab can show a verified "Confirmed"
// rather than just "someone ticked Ordered". Leave blank to opt a
// supplier out of auto-confirmation entirely.
//
// confirmationBodyMatch is only needed for suppliers ordered through a
// marketplace that emails from the SAME address for every supplier it
// routes (e.g. FoodByUs, Fresho) -- it additionally requires this
// substring to appear in the email body, so a shared From address can
// still be attributed to the right supplier(s).
function SupplierMetadataModal({ suppliers, metadata, orgId, onClose, onSaved }) {
  const [draft, setDraft] = useState(() => {
    const initial = {};
    for (const supplier of suppliers) {
      const existing = metadata.find(m => m.supplier === supplier);
      initial[supplier] = {
        orderChannel: existing?.order_channel || 'email',
        portalName: existing?.portal_name || '',
        searchUrlTemplate: existing?.search_url_template || '',
        confirmationEmailMatch: existing?.confirmation_email_match || '',
        confirmationBodyMatch: existing?.confirmation_body_match || '',
      };
    }
    return initial;
  });
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await Promise.all(suppliers.map(supplier => {
        const d = draft[supplier];
        return db.setSupplierMetadata(orgId, supplier, {
          order_channel: d.orderChannel,
          portal_name: d.portalName.trim() || null,
          search_url_template: d.searchUrlTemplate.trim() || null,
          confirmation_email_match: d.confirmationEmailMatch.trim() || null,
          confirmation_body_match: d.confirmationBodyMatch.trim() || null,
        });
      }));
      toast.success('Supplier settings saved');
      onSaved();
      onClose();
    } catch (err) {
      toast.error('Failed to save supplier settings: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Supplier Ordering Settings" onClose={onClose} maxWidth="max-w-2xl">
      <div className="space-y-4">
        <p className="text-xs text-gray-500">
          Classify how each supplier is ordered. Only "Portal" suppliers show up in the Ordering page's Agent View by default.
          Set a confirmation email match to have the Order Status tab verify "Ordered" against hello@itsrecess.com.au automatically.
        </p>
        {suppliers.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-6">No suppliers in the catalog yet.</p>
        ) : (
          <div className="space-y-3 max-h-[50vh] overflow-y-auto pr-1">
            {suppliers.map(supplier => {
              const d = draft[supplier];
              return (
                <div key={supplier} className="border border-gray-100 rounded-lg p-3 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium text-gray-800 truncate">{supplier}</span>
                    <select
                      value={d.orderChannel}
                      onChange={e => setDraft(prev => ({ ...prev, [supplier]: { ...prev[supplier], orderChannel: e.target.value } }))}
                      className="input-base bg-white w-auto py-1.5 text-sm flex-shrink-0"
                    >
                      {ORDER_CHANNEL_OPTIONS.map(o => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                  {d.orderChannel === 'portal' && (
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text" value={d.portalName}
                        onChange={e => setDraft(prev => ({ ...prev, [supplier]: { ...prev[supplier], portalName: e.target.value } }))}
                        placeholder="Portal name (optional)"
                        className="input-base text-xs py-1.5"
                      />
                      <input
                        type="text" value={d.searchUrlTemplate}
                        onChange={e => setDraft(prev => ({ ...prev, [supplier]: { ...prev[supplier], searchUrlTemplate: e.target.value } }))}
                        placeholder="Search URL template, e.g. https://portal.example/search?q={supplier_sku}"
                        className="input-base text-xs py-1.5"
                      />
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text" value={d.confirmationEmailMatch}
                      onChange={e => setDraft(prev => ({ ...prev, [supplier]: { ...prev[supplier], confirmationEmailMatch: e.target.value } }))}
                      placeholder="Confirmation email match, e.g. sales@bidfood.com.au (optional)"
                      className="input-base text-xs py-1.5"
                    />
                    <input
                      type="text" value={d.confirmationBodyMatch}
                      onChange={e => setDraft(prev => ({ ...prev, [supplier]: { ...prev[supplier], confirmationBodyMatch: e.target.value } }))}
                      placeholder="Also require in body, e.g. Fruitique (for shared senders)"
                      className="input-base text-xs py-1.5"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex gap-2 pt-2">
          <button onClick={save} disabled={saving || suppliers.length === 0} className="btn-primary flex-1">
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button onClick={onClose} className="btn-secondary">Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

function SearchInput({ value, onChange, placeholder = 'Search…' }) {
  return (
    <div className="relative w-full sm:w-64">
      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
      <input
        type="text"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className="input-base pl-9"
      />
      {value && (
        <button
          onClick={() => onChange('')}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-300 hover:text-gray-500"
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}

// Click-to-edit order qty — used on Stocktake, Ordering, and Transfers,
// always the same stock_item_sites.order_qty field, so editing it in any
// place updates the same value. isSet distinguishes "explicitly set" from
// "falling back to the reference qty" with a subtle highlight. When the
// item is ordered by the tray/box (item.order_pack_label), this displays
// and edits a pack count instead of the raw stored gram/ml value --
// onCommit always still receives the raw value, converted back.
function EditableQty({ value, isSet, item, referenceQty, onCommit }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  // How many stored (raw g/ml) units one typed draft unit is worth --
  // e.g. 1000 while editing "3" meaning 3kg of a gram-uom item. Scaled
  // off the item's reference/par qty rather than the value being edited,
  // so a wrong small value (e.g. 3 g mistakenly entered for "3 kg")
  // still opens in kg instead of hiding the mismatch by opening in g.
  const [multiplier, setMultiplier] = useState(1);
  const usePack = usesOrderPack(item);
  const scale = humanScale(referenceQty ?? value, item?.uom);

  function start() {
    if (usePack) {
      setDraft(trimNum(orderPackCount(value, item)));
      setMultiplier(Number(item.pack_size));
    } else {
      setDraft(trimNum(value / scale.divisor));
      setMultiplier(scale.divisor);
    }
    setEditing(true);
  }

  function commit() {
    setEditing(false);
    const parsed = parseFloat(draft);
    if (isNaN(parsed) || parsed < 0) return;
    const newValue = parsed * multiplier;
    if (newValue === value) return;
    onCommit(newValue);
  }

  if (editing) {
    const editUnit = usePack
      ? `${item.order_pack_label}${draft === '1' ? '' : 's'}`
      : scale.unit;
    return (
      <span className="inline-flex items-center gap-1">
        <input
          type="number" min="0" step="any" autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') setEditing(false); }}
          className="input-base w-20 text-center px-2 py-1"
        />
        {editUnit && <span className="text-xs text-gray-400">{editUnit}</span>}
      </span>
    );
  }

  return (
    <button
      onClick={start}
      className={`min-w-20 inline-flex items-center justify-center px-2 py-1 rounded-lg font-semibold transition-colors hover:bg-gray-100 whitespace-nowrap ${isSet ? 'text-gray-900' : 'text-gray-500'}`}
      style={isSet ? { backgroundColor: 'color-mix(in srgb, var(--primary) 10%, white)' } : undefined}
      title={usePack ? `Click to set how many ${item.order_pack_label}s to order (${item.pack_size}${item.uom} per ${item.order_pack_label})` : 'Click to set how much to order'}
    >
      {formatOrderQty(value, item, referenceQty)}
    </button>
  );
}

// ── Modal ─────────────────────────────────────────────────────────────────────

function Modal({ title, onClose, children, maxWidth = 'max-w-md' }) {
  return (
    <div className="modal-overlay">
      <div className={`modal-container ${maxWidth} max-h-[90vh] flex flex-col`}>
        <div className="modal-header flex-shrink-0">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <button onClick={onClose} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors">
            <X size={16} />
          </button>
        </div>
        <div className="modal-body overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

// ── Status Dropdown ────────────────────────────────────────────────────────────

function StatusDropdown({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    function handleClick(e) {
      if (btnRef.current?.contains(e.target)) return;
      if (menuRef.current?.contains(e.target)) return;
      setOpen(false);
    }
    function handleDismiss() { setOpen(false); }
    document.addEventListener('mousedown', handleClick);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [open]);

  function toggle() {
    if (!open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setCoords({ top: rect.bottom + 6, left: rect.left });
    }
    setOpen(o => !o);
  }

  const cfg = STATUS_CONFIG[value] || STATUS_CONFIG.in_stock;

  return (
    <>
      <button
        ref={btnRef}
        onClick={toggle}
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-all hover:shadow-soft whitespace-nowrap ${cfg.bg} ${cfg.text} ${cfg.border}`}
      >
        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${cfg.dot}`} />
        {cfg.label}
        <ChevronDown size={11} className="ml-0.5 opacity-60 flex-shrink-0" />
      </button>
      {open && coords && createPortal(
        <div
          ref={menuRef}
          style={{ position: 'fixed', top: coords.top, left: coords.left }}
          className="bg-white rounded-xl shadow-elevated border border-gray-100 z-50 overflow-hidden min-w-[190px] animate-fade-in"
        >
          {Object.entries(STATUS_CONFIG).map(([key, s]) => (
            <button
              key={key}
              onClick={() => { onChange(key); setOpen(false); }}
              className={`w-full flex items-center gap-2 px-3 py-2 text-xs font-medium transition-colors hover:bg-gray-50 text-left ${key === value ? 'bg-gray-50' : ''}`}
            >
              <span className={`w-2 h-2 rounded-full flex-shrink-0 ${s.dot}`} />
              {s.label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}

// Marks the first row of each category cluster down a (category-sorted)
// list of rows, so a supplier-grouped table can insert a labelled divider
// between categories instead of relying on a hard-to-read alternating tint.
function withCategoryDividers(rows) {
  let prevCategory = null;
  return rows.map((row, i) => {
    const cat = row.item.category || 'Uncategorized';
    const isNewCategory = i === 0 || cat !== prevCategory;
    prevCategory = cat;
    return { row, isNewCategory, category: cat };
  });
}

// ── Stocktake Tab ─────────────────────────────────────────────────────────────
// Pure flagging — status only. Order qty and marking things as ordered
// live in the Ordering tab, which works off whatever gets flagged here.

// Every active staff flag in one list -- SKUs and prepared components, every
// site -- so you can see at a glance what's been flagged, how urgent, by whom
// and when. (Stocktake shows SKU flags inline per site; prepared-component
// flags appear nowhere else in R-Stock.) Clearing dismisses a flag, exactly
// as it does from Stocktake.
function StaffFlagsTab({ items, sites, components, componentSites, locations, onClearItemFlag, onClearComponentFlag }) {
  const [siteId, setSiteId] = useState('');      // '' = all sites
  const [level, setLevel] = useState('all');     // 'all' | 'order_soon' | 'low'
  const [person, setPerson] = useState(null);    // flaggerKey, or null for everyone

  const all = useMemo(() => {
    const itemById = new Map(items.map(i => [i.id, i]));
    const componentById = new Map(components.map(c => [c.id, c]));
    const siteIds = new Set(locations.map(l => l.id));
    const rows = [];
    sites.forEach(r => {
      const it = itemById.get(r.item_id);
      if (!r.staff_flag_level || !it || !siteIds.has(r.location_id)) return;
      rows.push({ key: `i-${r.id}`, kind: 'item', rowId: r.id, name: it.name, sub: [it.sku, it.uom].filter(Boolean).join(' · '), locationId: r.location_id, level: r.staff_flag_level, by: r.staff_flagged_by_name, at: r.staff_flagged_at });
    });
    componentSites.forEach(r => {
      const c = componentById.get(r.component_id);
      if (!r.staff_flag_level || !c || !siteIds.has(r.location_id)) return;
      rows.push({ key: `c-${r.id}`, kind: 'component', rowId: r.id, name: c.name, sub: c.uom || '', locationId: r.location_id, level: r.staff_flag_level, by: r.staff_flagged_by_name, at: r.staff_flagged_at });
    });
    return rows;
  }, [items, sites, components, componentSites, locations]);

  const scoped = all.filter(r => (!siteId || r.locationId === siteId) && (level === 'all' || r.level === level));
  const flaggers = useMemo(() => {
    const byKey = new Map();
    scoped.forEach(r => {
      const key = flaggerKey({ staff_flagged_by_name: r.by });
      const e = byKey.get(key) || { key, label: key === UNNAMED_KEY ? 'No name given' : r.by.trim(), count: 0 };
      e.count++;
      byKey.set(key, e);
    });
    return [...byKey.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [scoped]); // eslint-disable-line react-hooks/exhaustive-deps

  // If the person you'd filtered to has nothing left in this scope, drop the filter
  const activePerson = person && flaggers.some(f => f.key === person) ? person : null;
  const visible = scoped
    .filter(r => !activePerson || flaggerKey({ staff_flagged_by_name: r.by }) === activePerson)
    .sort((a, b) => (a.level === b.level ? 0 : a.level === 'order_soon' ? -1 : 1) || new Date(b.at || 0) - new Date(a.at || 0));

  const locationName = (id) => locations.find(l => l.id === id)?.name || '—';
  const urgentCount = all.filter(r => r.level === 'order_soon').length;
  const pill = (active, onClick, label, extra) => (
    <button onClick={onClick} className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${active ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>{label}{extra}</button>
  );

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Staff flags</h2>
          <p className="text-xs text-gray-400">
            {all.length === 0 ? 'Nothing flagged right now' : `${all.length} active · ${urgentCount} urgent`} · from the staff Stock Check, SKUs and prepared components
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex bg-gray-100 p-0.5 rounded-lg">
            {pill(siteId === '', () => setSiteId(''), 'All sites')}
            {locations.map(l => <React.Fragment key={l.id}>{pill(siteId === l.id, () => setSiteId(l.id), l.name)}</React.Fragment>)}
          </div>
          <div className="flex bg-gray-100 p-0.5 rounded-lg">
            {pill(level === 'all', () => setLevel('all'), 'All')}
            {pill(level === 'order_soon', () => setLevel('order_soon'), 'Urgent')}
            {pill(level === 'low', () => setLevel('low'), 'Running low')}
          </div>
        </div>
      </div>

      {flaggers.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mr-0.5">Flagged by</span>
          {flaggers.map(f => {
            const active = activePerson === f.key;
            return (
              <button key={f.key} onClick={() => setPerson(active ? null : f.key)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${active ? 'bg-rose-600 text-white' : 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'}`}>
                {f.label}
                <span className={`font-semibold ${active ? 'text-white' : 'text-rose-900'}`}>{f.count}</span>
                {active && <X size={10} className="flex-shrink-0" />}
              </button>
            );
          })}
        </div>
      )}

      {visible.length === 0 ? (
        <EmptyState Icon={Flag} title={all.length === 0 ? 'No active flags' : 'No flags match those filters'}
          hint={all.length === 0 ? 'When staff flag something running low on the Stock Check, it shows up here with their name.' : undefined} />
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-soft overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="text-left text-[11px] font-semibold uppercase tracking-wide text-gray-400 border-b border-gray-100">
                <th className="px-4 py-2.5">Item</th>
                <th className="px-3 py-2.5">Site</th>
                <th className="px-3 py-2.5">Level</th>
                <th className="px-3 py-2.5">Flagged by</th>
                <th className="px-3 py-2.5">When</th>
                <th className="px-3 py-2.5 w-10" />
              </tr>
            </thead>
            <tbody>
              {visible.map(r => (
                <tr key={r.key} className="border-b border-gray-50 last:border-b-0 hover:bg-gray-50/70">
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[15px] font-semibold text-gray-900">{r.name}</span>
                      {r.kind === 'component' && <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-100 text-[10px] font-semibold">Prepared</span>}
                    </div>
                    {r.sub && <div className="text-xs text-gray-400">{r.sub}</div>}
                  </td>
                  <td className="px-3 py-2.5 text-sm text-gray-600 whitespace-nowrap">{locationName(r.locationId)}</td>
                  <td className="px-3 py-2.5">
                    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold whitespace-nowrap ${r.level === 'order_soon' ? 'bg-rose-600 text-white' : 'bg-rose-50 text-rose-700 border border-rose-200'}`}>
                      <Flag size={9} className="flex-shrink-0" />{r.level === 'order_soon' ? 'Urgent' : 'Running Low'}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-sm text-gray-800 whitespace-nowrap">
                    {r.by ? <span className="font-medium">{r.by}</span> : <span className="italic text-gray-400">no name given</span>}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-gray-500 whitespace-nowrap" title={r.at ? new Date(r.at).toLocaleString('en-AU') : undefined}>
                    {r.at ? timeAgo(new Date(r.at).getTime()) : '—'}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button onClick={() => (r.kind === 'item' ? onClearItemFlag(r.rowId) : onClearComponentFlag(r.rowId))}
                      title="Clear this flag" className="p-1.5 rounded-md text-gray-300 hover:text-rose-600 hover:bg-rose-50 transition-colors"><X size={14} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Who flagged a row, as a case-insensitive grouping key ("sam" and "Sam " are
// one person); rows flagged without a name group together under UNNAMED_KEY.
const UNNAMED_KEY = '__unnamed';
const flaggerKey = (row) => (row.staff_flagged_by_name || '').trim().toLowerCase() || UNNAMED_KEY;

function StocktakeTab({ items, sites, locations, selectedLocationId, onSelectLocation, onUpdateStatus, onUpdateOrderQty, onClearFlag, lastOrderedByKey, pinnedCategory, mySuppliers, onManageSuppliers }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const [collapsed, setCollapsed] = useState({});
  const [search, setSearch] = useState('');
  const [groupBy, setGroupBy] = useState('supplier');
  const [categoryFilters, setCategoryFilters] = useState([]);
  const [myOnly, setMyOnly] = useState(false);
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [flaggedBy, setFlaggedBy] = useState(null); // flaggerKey of one person, or null for everyone
  const toggleGroup = key => setCollapsed(c => ({ ...c, [key]: !c[key] }));

  const availableCategories = useMemo(
    () => [...new Set(items.map(i => i.category).filter(Boolean))].sort(),
    [items]
  );

  // pinnedCategory scopes this same view to one category (e.g. the
  // Packaging tab) without needing a separate data model or component —
  // items still show up in the unfiltered Stocktake tab too. categoryFilters
  // is the user-facing version of the same idea for the general tab, and
  // can select several categories at once. myOnly is the same idea again,
  // for "just the suppliers assigned to me".
  const siteRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sites
      .filter(s => s.location_id === selectedLocationId)
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item)
      .filter(r => !pinnedCategory || r.item.category === pinnedCategory)
      .filter(r => categoryFilters.length === 0 || categoryFilters.includes(r.item.category))
      .filter(r => !myOnly || mySuppliers.includes(r.supplier))
      .filter(r => !flaggedOnly || r.staff_flag_level)
      .filter(r => !flaggedBy || (r.staff_flag_level && flaggerKey(r) === flaggedBy))
      .filter(r => !q || r.item.name.toLowerCase().includes(q) || (r.item.sku || '').toLowerCase().includes(q));
  }, [sites, selectedLocationId, itemById, pinnedCategory, categoryFilters, myOnly, flaggedOnly, flaggedBy, mySuppliers, search]);

  const grouped = useMemo(() => {
    const groups = {};
    for (const row of siteRows) {
      const key = groupBy === 'category' ? (row.item.category || 'Uncategorized') : (row.supplier || 'No Supplier');
      (groups[key] = groups[key] || []).push(row);
    }
    // Within each group, sort by category then name -- a no-op on the
    // category itself when grouped by category, but on the default
    // supplier grouping this keeps same-category items clustered
    // together before falling back to alphabetical.
    for (const rows of Object.values(groups)) {
      rows.sort((a, b) =>
        (a.item.category || '').localeCompare(b.item.category || '') ||
        (a.item.sort_order || 0) - (b.item.sort_order || 0) ||
        a.item.name.localeCompare(b.item.name)
      );
    }
    return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
  }, [siteRows, groupBy]);

  // Balance the two columns by total item count, not just alternating —
  // a plain left/right split leaves a huge gap next to a short supplier
  // when its row-partner (e.g. Bidfood) has way more items.
  const [leftColumn, rightColumn] = useMemo(() => {
    const left = [];
    const right = [];
    let leftCount = 0;
    let rightCount = 0;
    for (const entry of grouped) {
      const rowCount = entry[1].length;
      if (leftCount <= rightCount) { left.push(entry); leftCount += rowCount; }
      else { right.push(entry); rightCount += rowCount; }
    }
    return [left, right];
  }, [grouped]);

  // Per-person tally for the "Flagged by" chips: this site only, ignoring the
  // other filters so the chips don't shuffle as you click around.
  const flaggers = useMemo(() => {
    const byKey = new Map();
    sites.forEach(r => {
      if (r.location_id !== selectedLocationId || !r.staff_flag_level) return;
      const key = flaggerKey(r);
      const entry = byKey.get(key) || { key, label: key === UNNAMED_KEY ? 'No name given' : r.staff_flagged_by_name.trim(), count: 0 };
      entry.count++;
      byKey.set(key, entry);
    });
    return [...byKey.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [sites, selectedLocationId]);

  const noStock  = siteRows.filter(r => r.current_status === 'no_stock').length;
  const lowStock = siteRows.filter(r => r.current_status === 'low_stock').length;
  const staffFlaggedLow = siteRows.filter(r => r.staff_flag_level === 'low').length;
  const staffFlaggedOrderSoon = siteRows.filter(r => r.staff_flag_level === 'order_soon').length;

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  function renderGroup([groupKey, rows]) {
    const isCollapsed = !!collapsed[groupKey];
    const GroupIcon = groupBy === 'category' ? Tag : Truck;
    return (
      <div key={groupKey}>
        <button
          onClick={() => toggleGroup(groupKey)}
          className="w-full flex items-center gap-1.5 mb-2 group"
        >
          <ChevronDown size={13} className={`text-gray-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`} />
          <GroupIcon size={12} className="text-gray-400" />
          <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider group-hover:text-gray-700 transition-colors">
            {groupKey}
          </h3>
          <span className="text-xs text-gray-400">· {rows.length} item{rows.length !== 1 ? 's' : ''}</span>
        </button>
        {!isCollapsed && (
        <div className="card overflow-hidden">
          <table className="w-full text-sm table-fixed">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50/80">
                <th className="w-[46%] px-3 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Item</th>
                <th className="w-[22%] px-3 py-2 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Qty</th>
                <th className="w-[32%] px-3 py-2 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Status</th>
              </tr>
            </thead>
            <tbody>
              {withCategoryDividers(rows).map(({ row, isNewCategory, category }, idx) => {
                const info = lastOrderedInfo(row, lastOrderedByKey);
                const tone = lastOrderedTone(info);
                return (
                <React.Fragment key={row.id}>
                  {groupBy === 'supplier' && isNewCategory && (
                    <tr>
                      <td colSpan={3} className={`px-3 ${idx === 0 ? '' : 'pt-2.5'} pb-1`}>
                        <div className="flex items-center gap-1.5">
                          <Tag size={10} className="text-gray-400 flex-shrink-0" />
                          <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">{category}</span>
                          <span className="flex-1 h-px bg-gray-100" />
                        </div>
                      </td>
                    </tr>
                  )}
                  <tr className="border-b border-gray-50 last:border-b-0 hover:bg-gray-50/70 transition-colors">
                    <td className="px-3 py-2">
                      <div className="min-w-0 flex items-center gap-1.5">
                        <span className="text-[15px] font-semibold text-gray-900 truncate flex-1 min-w-0">{row.item.name}</span>
                        {/* The one badge on the row that staff put there themselves --
                            kept as the sole bold, coloured tag so it's what the eye
                            catches first. Same hue at two intensities communicates
                            severity without adding another competing colour. */}
                        {row.staff_flag_level && (
                          <button
                            onClick={() => onClearFlag(row.id)}
                            title={`Marked ${row.staff_flag_level === 'order_soon' ? 'urgent' : 'running low'} by ${row.staff_flagged_by_name || 'a staff member'}${row.staff_flagged_at ? ' on ' + new Date(row.staff_flagged_at).toLocaleDateString('en-AU') : ''} -- click to clear`}
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold whitespace-nowrap flex-shrink-0 transition-colors ${
                              row.staff_flag_level === 'order_soon'
                                ? 'bg-rose-600 text-white hover:bg-rose-700'
                                : 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'
                            }`}
                          >
                            <Flag size={9} className="flex-shrink-0" />
                            {row.staff_flag_level === 'order_soon' ? 'Urgent' : 'Running Low'}
                            <X size={9} className="flex-shrink-0" />
                          </button>
                        )}
                      </div>
                      {/* Last-ordered recency is background context, not an alert --
                          a plain muted line with just a tone dot reads as secondary
                          instead of competing with the flag badge above. */}
                      <div className="text-xs text-gray-400 truncate mb-1">{row.item.sku} · {row.item.uom}</div>
                      {row.staff_flag_level && (
                        <div className="text-[11px] text-rose-700/80 truncate mb-1">
                          Flagged by{' '}
                          {row.staff_flagged_by_name
                            ? <span className="font-semibold">{row.staff_flagged_by_name}</span>
                            : <span className="italic text-gray-400">no name given</span>}
                          {row.staff_flagged_at ? ` · ${timeAgo(new Date(row.staff_flagged_at).getTime())}` : ''}
                        </div>
                      )}
                      <div className="inline-flex items-center gap-1.5 text-[10.5px] text-gray-400">
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${LAST_ORDERED_TONE_CLASSES[tone].dot}`} />
                        {info.label}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <div className="text-[10px] text-gray-400 leading-none mb-1">ref {formatOrderQty(row.reference_order_qty, row.item)}</div>
                      <EditableQty
                        value={row.order_qty ?? row.reference_order_qty ?? 0}
                        isSet={row.order_qty !== null && row.order_qty !== undefined}
                        item={row.item}
                        referenceQty={row.reference_order_qty}
                        onCommit={val => onUpdateOrderQty(row.id, val)}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <StatusDropdown
                        value={row.current_status}
                        onChange={status => onUpdateStatus(row.id, status)}
                      />
                    </td>
                  </tr>
                </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />
        <div className="flex items-center gap-2 flex-wrap">
          {!pinnedCategory && (
            <CategoryFilterMultiSelect value={categoryFilters} onChange={setCategoryFilters} categories={availableCategories} />
          )}
          <GroupBySwitcher value={groupBy} onChange={setGroupBy} />
          <MySuppliersToggle active={myOnly} onToggle={() => setMyOnly(o => !o)} hasAssignments={mySuppliers.length > 0} onManage={onManageSuppliers} />
          <FlaggedOnlyToggle active={flaggedOnly} onToggle={() => setFlaggedOnly(o => !o)} count={staffFlaggedOrderSoon + staffFlaggedLow} />
          <SearchInput value={search} onChange={setSearch} placeholder="Search items or SKU…" />
        </div>
      </div>

      {/* One calm summary line instead of four stacked, differently-
          coloured alert boxes -- each count keeps a tiny tone dot so the
          at-a-glance read is still there, just without four competing
          banners fighting for attention above the list. */}
      {(noStock > 0 || lowStock > 0 || staffFlaggedOrderSoon > 0 || staffFlaggedLow > 0) && (
        <div className="flex items-center gap-2 flex-wrap">
          {noStock > 0 && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-gray-50 border border-gray-100 text-xs text-gray-600">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
              <span className="font-semibold text-gray-900">{noStock}</span> no stock
            </span>
          )}
          {lowStock > 0 && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-gray-50 border border-gray-100 text-xs text-gray-600">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0" />
              <span className="font-semibold text-gray-900">{lowStock}</span> low stock
            </span>
          )}
          {staffFlaggedOrderSoon > 0 && (
            <button
              onClick={() => setFlaggedOnly(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-gray-50 border border-gray-100 text-xs text-gray-600 hover:bg-rose-50 hover:border-rose-200 transition-colors"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-rose-600 flex-shrink-0" />
              <span className="font-semibold text-gray-900">{staffFlaggedOrderSoon}</span> urgent flag{staffFlaggedOrderSoon !== 1 ? 's' : ''}
            </button>
          )}
          {staffFlaggedLow > 0 && (
            <button
              onClick={() => setFlaggedOnly(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-gray-50 border border-gray-100 text-xs text-gray-600 hover:bg-rose-50 hover:border-rose-200 transition-colors"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-rose-300 flex-shrink-0" />
              <span className="font-semibold text-gray-900">{staffFlaggedLow}</span> low flag{staffFlaggedLow !== 1 ? 's' : ''}
            </button>
          )}
        </div>
      )}

      {flaggers.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mr-0.5">Flagged by</span>
          {flaggers.map(f => {
            const active = flaggedBy === f.key;
            return (
              <button
                key={f.key}
                onClick={() => setFlaggedBy(active ? null : f.key)}
                title={active ? 'Show everyone again' : `Show only what ${f.key === UNNAMED_KEY ? 'unnamed staff' : f.label} flagged`}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${active ? 'bg-rose-600 text-white' : 'bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100'}`}
              >
                {f.label}
                <span className={`font-semibold ${active ? 'text-white' : 'text-rose-900'}`}>{f.count}</span>
                {active && <X size={10} className="flex-shrink-0" />}
              </button>
            );
          })}
        </div>
      )}

      {siteRows.length === 0 ? (
        <EmptyState
          Icon={search ? Search : Package}
          title={
            search ? `No items match "${search}"`
            : myOnly ? 'None of your assigned suppliers have items at this site'
            : categoryFilters.length > 0 ? `No items in ${categoryFilters.join(', ')} assigned to this site`
            : pinnedCategory ? `No ${pinnedCategory} items assigned to this site yet`
            : 'No items assigned to this site yet'
          }
          hint={search || categoryFilters.length > 0 || myOnly ? 'Try a different filter.' : 'Add or upload some in the Items tab.'}
        />
      ) : (
        <div className="flex flex-col lg:flex-row gap-4 items-start">
          <div className="flex-1 min-w-0 w-full space-y-4">{leftColumn.map(renderGroup)}</div>
          <div className="flex-1 min-w-0 w-full space-y-4">{rightColumn.map(renderGroup)}</div>
        </div>
      )}
    </div>
  );
}

// ── Ordering Tab ──────────────────────────────────────────────────────────────
// The actionable worklist: only items flagged as needing attention in
// Stocktake (anything but In Stock), with an editable order qty and a
// checkbox to confirm it's been ordered.

const NEEDS_ORDER_STATUSES = ['no_stock', 'low_stock', 'order_moq'];

// Local calendar date (not UTC) -- toISOString() shifts a date backward for
// anyone in Sydney checking stock in the early morning, since UTC is still
// on "yesterday" until mid-morning local time.
function localDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todayStr() { return localDateStr(new Date()); }
function tomorrowStr() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return localDateStr(d);
}

function slugify(str) {
  return (str || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

// This app has no client-side router anywhere -- everything else is plain
// React state. This hook is scoped tightly to the Ordering page's Agent
// View, which specifically needs a bookmarkable/shareable URL for a
// browser agent to be pointed at directly. Reads on mount, writes via
// history.replaceState (no extra history entries per filter change), and
// listens for back/forward navigation.
function useOrderingUrlState() {
  const readParams = () => new URLSearchParams(window.location.search);

  const [view, setViewState] = useState(() => (readParams().get('view') === 'agent' ? 'agent' : 'standard'));
  const [locationSlug, setLocationSlugState] = useState(() => readParams().get('location') || '');
  const [supplierSlug, setSupplierSlugState] = useState(() => readParams().get('supplier') || '');

  useEffect(() => {
    const onPopState = () => {
      const p = readParams();
      setViewState(p.get('view') === 'agent' ? 'agent' : 'standard');
      setLocationSlugState(p.get('location') || '');
      setSupplierSlugState(p.get('supplier') || '');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const writeParams = useCallback((next) => {
    const p = readParams();
    for (const [key, value] of Object.entries(next)) {
      if (value) p.set(key, value); else p.delete(key);
    }
    const qs = p.toString();
    const url = `${window.location.pathname}${qs ? `?${qs}` : ''}`;
    window.history.replaceState(null, '', url);
  }, []);

  // Stable identities (useCallback) so effects elsewhere that call these
  // don't need to re-run just because this hook re-rendered.
  const setView = useCallback((v) => {
    setViewState(v);
    writeParams({ view: v === 'agent' ? 'agent' : null, location: locationSlug, supplier: supplierSlug });
  }, [writeParams, locationSlug, supplierSlug]);
  const setLocationSlug = useCallback((slug) => {
    setLocationSlugState(prev => (prev === slug ? prev : slug));
    writeParams({ view: view === 'agent' ? 'agent' : null, location: slug, supplier: supplierSlug });
  }, [writeParams, view, supplierSlug]);
  const setSupplierSlug = useCallback((slug) => {
    setSupplierSlugState(prev => (prev === slug ? prev : slug));
    writeParams({ view: view === 'agent' ? 'agent' : null, location: locationSlug, supplier: slug });
  }, [writeParams, view, locationSlug]);

  return { view, setView, locationSlug, setLocationSlug, supplierSlug, setSupplierSlug };
}

// ── Stock Check Tab (end-of-day shelf walk → replenishment routing) ───────
// Fast, exception-friendly: every active item at the selected location,
// grouped and ordered exactly like the physical shelf (category ->
// sort_order), defaulting to "full" so the closer only taps the ones
// that are actually down. Submitting writes stock_check_lines (the
// history), writes current_level/current_status back onto
// stock_item_sites (so supplier-route flags show up for free in the
// existing Ordering tab / Order Status tab / 8pm email / Bidfood
// auto-confirm), and auto-creates a Transfer Hub request for every
// flagged transfer-route item.

const LEVEL_RANK = { full: 4, half: 3, low: 2, critical: 1 };
const LEVELS = [
  { id: 'full',     label: 'Full' },
  { id: 'half',     label: 'Half' },
  { id: 'low',      label: '<Half' },
  { id: 'critical', label: 'Critical' },
];
const LEVEL_CONFIG = {
  full:     { label: 'Full',     bg: 'bg-green-100', text: 'text-green-700', ring: 'ring-green-500' },
  half:     { label: 'Half',     bg: 'bg-blue-100',  text: 'text-blue-700',  ring: 'ring-blue-500'  },
  low:      { label: '<Half',    bg: 'bg-amber-100', text: 'text-amber-700', ring: 'ring-amber-500' },
  critical: { label: 'Critical', bg: 'bg-red-100',   text: 'text-red-700',   ring: 'ring-red-500'   },
};

function StockCheckTab({ items, sites, locations, selectedLocationId, onSelectLocation, orgId, user, onRefresh }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const [levels, setLevels] = useState({}); // siteId -> level
  const [submitting, setSubmitting] = useState(false);
  const [lastCheck, setLastCheck] = useState(null);

  const siteRows = useMemo(() => {
    return sites
      .filter(s => s.location_id === selectedLocationId)
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item && r.item.active !== false)
      .sort((a, b) =>
        (a.item.category || '').localeCompare(b.item.category || '') ||
        (a.item.sort_order || 0) - (b.item.sort_order || 0) ||
        a.item.name.localeCompare(b.item.name)
      );
  }, [sites, selectedLocationId, itemById]);

  useEffect(() => {
    setLevels({});
    if (!orgId || !selectedLocationId) return;
    db.getLatestStockCheck(orgId, selectedLocationId).then(setLastCheck).catch(() => setLastCheck(null));
  }, [orgId, selectedLocationId]);

  const levelFor = (siteId) => levels[siteId] || 'full';
  const setLevel = (siteId, level) => setLevels(prev => ({ ...prev, [siteId]: level }));

  const flaggedCount = siteRows.filter(r => LEVEL_RANK[levelFor(r.id)] <= LEVEL_RANK[r.reorder_trigger_level || 'low']).length;

  async function handleSubmit() {
    if (siteRows.length === 0) return;
    setSubmitting(true);
    try {
      const sourceLocationNameById = Object.fromEntries(locations.map(l => [l.id, l.name]));
      const lines = siteRows.map(r => ({ site: r, level: levelFor(r.id) }));
      const result = await db.submitStockCheck(orgId, selectedLocationId, lines, {
        performedBy: user?.id,
        performedByName: user?.email || null,
        sourceLocationNameById,
      });
      toast.success(
        result.flaggedCount === 0
          ? 'Stock check submitted — nothing flagged'
          : `Stock check submitted — ${result.flaggedCount} flagged (${result.supplierCount} to order, ${result.transferCount} transfer)`
      );
      setLevels({});
      onRefresh();
      db.getLatestStockCheck(orgId, selectedLocationId).then(setLastCheck).catch(() => {});
    } catch (err) {
      toast.error('Failed to submit stock check: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />
        {lastCheck && (
          <span className="text-xs text-gray-400">
            Last check {timeAgo(new Date(lastCheck.performed_at).getTime())}{lastCheck.performed_by_name ? ` by ${lastCheck.performed_by_name}` : ''}
          </span>
        )}
      </div>

      {siteRows.length === 0 ? (
        <EmptyState Icon={Flag} title="No items at this site yet" hint="Assign items to this location in the Items tab first." />
      ) : (
        <>
          <div className="card divide-y divide-gray-50 overflow-hidden">
            {withCategoryDividers(siteRows).map(({ row, isNewCategory, category }) => (
              <React.Fragment key={row.id}>
                {isNewCategory && (
                  <div className="px-4 py-2 bg-gray-50/80 text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                    {category}
                  </div>
                )}
                <div className="px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-gray-900">{row.item.name}</div>
                    <div className="text-xs text-gray-400">{row.item.order_pack_label || row.item.uom}</div>
                  </div>
                  <div className="flex gap-1.5 shrink-0">
                    {LEVELS.map(l => {
                      const active = levelFor(row.id) === l.id;
                      const cfg = LEVEL_CONFIG[l.id];
                      return (
                        <button
                          key={l.id}
                          onClick={() => setLevel(row.id, l.id)}
                          className={`px-3 py-2.5 rounded-lg text-xs font-semibold border transition-all ${
                            active ? `${cfg.bg} ${cfg.text} ring-2 ${cfg.ring} border-transparent` : 'bg-white text-gray-500 border-gray-200 hover:border-gray-300'
                          }`}
                        >
                          {l.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </React.Fragment>
            ))}
          </div>

          <div className="flex items-center justify-between gap-3 sticky bottom-4">
            <span className="text-sm text-gray-500">
              {flaggedCount === 0 ? 'Nothing flagged yet' : `${flaggedCount} item${flaggedCount !== 1 ? 's' : ''} will be flagged`}
            </span>
            <button onClick={handleSubmit} disabled={submitting} className="btn-primary flex items-center gap-2 px-5 py-2.5 disabled:opacity-50">
              <Check size={15} /> {submitting ? 'Submitting…' : 'Submit Stock Check'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// Standard vs Agent view -- shares the Ordering page's location switcher
// but is otherwise a completely separate rendering path (see AgentOrderingView).
function OrderingViewSwitcher({ value, onChange }) {
  return (
    <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-xl w-fit">
      {[['standard', 'Standard'], ['agent', 'Agent view']].map(([key, label]) => (
        <button
          key={key}
          onClick={() => onChange(key)}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${value === key ? 'tab-active' : 'tab-inactive'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function OrderingTab({ items, sites, locations, selectedLocationId, onSelectLocation, onUpdateOrderQty, onUpdateOrdered, onUpdateDeferredUntil, mySuppliers, onManageSuppliers, supplierMetadata, onManageSupplierMetadata }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const [groupBy, setGroupBy] = useState('supplier');
  const [categoryFilters, setCategoryFilters] = useState([]);
  const [myOnly, setMyOnly] = useState(false);

  const urlState = useOrderingUrlState();

  // One-directional sync: the URL's location slug is applied to
  // selectedLocationId exactly once, as soon as locations have loaded (a
  // bookmarked/shared link like ?location=crown-st should select that
  // site on open). After that, selectedLocationId is the single source of
  // truth and is one-way mirrored back to the URL below -- deliberately
  // not a two-way binding, so there's no possibility of the two effects
  // fighting each other regardless of how often `locations` re-renders.
  const appliedUrlLocationRef = useRef(false);
  useEffect(() => {
    if (appliedUrlLocationRef.current || !urlState.locationSlug || locations.length === 0) return;
    appliedUrlLocationRef.current = true;
    const match = locations.find(l => slugify(l.name) === urlState.locationSlug);
    if (match && match.id !== selectedLocationId) onSelectLocation(match.id);
  }, [urlState.locationSlug, locations, selectedLocationId, onSelectLocation]);

  useEffect(() => {
    const current = locations.find(l => l.id === selectedLocationId);
    if (current) urlState.setLocationSlug(slugify(current.name));
  }, [selectedLocationId, locations, urlState.setLocationSlug]); // eslint-disable-line react-hooks/exhaustive-deps

  const availableCategories = useMemo(
    () => [...new Set(items.map(i => i.category).filter(Boolean))].sort(),
    [items]
  );

  const siteRows = useMemo(() => {
    return sites
      .filter(s => s.location_id === selectedLocationId && NEEDS_ORDER_STATUSES.includes(s.current_status))
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item)
      .filter(r => categoryFilters.length === 0 || categoryFilters.includes(r.item.category))
      .filter(r => !myOnly || mySuppliers.includes(r.supplier));
  }, [sites, selectedLocationId, itemById, categoryFilters, myOnly, mySuppliers]);

  const grouped = useMemo(() => {
    const groups = {};
    for (const row of siteRows) {
      const key = groupBy === 'category' ? (row.item.category || 'Uncategorized') : (row.supplier || 'No Supplier');
      (groups[key] = groups[key] || []).push(row);
    }
    // Sort by category then name within each group so same-category items
    // cluster together -- lets the category band actually mean something.
    for (const rows of Object.values(groups)) {
      rows.sort((a, b) =>
        (a.item.category || '').localeCompare(b.item.category || '') ||
        (a.item.sort_order || 0) - (b.item.sort_order || 0) ||
        a.item.name.localeCompare(b.item.name)
      );
    }
    return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
  }, [siteRows, groupBy]);

  const orderedCount = siteRows.filter(r => r.ordered).length;

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  if (urlState.view === 'agent') {
    return (
      <AgentOrderingView
        items={items}
        sites={sites}
        locations={locations}
        selectedLocationId={selectedLocationId}
        onSelectLocation={onSelectLocation}
        supplierMetadata={supplierMetadata}
        urlState={urlState}
        onManageSupplierMetadata={onManageSupplierMetadata}
      />
    );
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />
        <div className="flex items-center gap-2 flex-wrap">
          <OrderingViewSwitcher value={urlState.view} onChange={urlState.setView} />
          <CategoryFilterMultiSelect value={categoryFilters} onChange={setCategoryFilters} categories={availableCategories} />
          <GroupBySwitcher value={groupBy} onChange={setGroupBy} />
          <MySuppliersToggle active={myOnly} onToggle={() => setMyOnly(o => !o)} hasAssignments={mySuppliers.length > 0} onManage={onManageSuppliers} />
        </div>
      </div>

      {siteRows.length > 0 && (
        <div className="flex items-center gap-2.5 rounded-xl px-4 py-3 border" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 8%, white)', borderColor: 'color-mix(in srgb, var(--primary) 20%, white)' }}>
          <div className="w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 18%, white)' }}>
            <ShoppingCart size={14} style={{ color: 'var(--primary)' }} />
          </div>
          <span className="text-sm font-medium" style={{ color: 'var(--primary-dk)' }}>
            {siteRows.length} item{siteRows.length !== 1 ? 's' : ''} need{siteRows.length === 1 ? 's' : ''} ordering
            {orderedCount > 0 && ` · ${orderedCount} already marked as ordered`}
          </span>
        </div>
      )}

      {siteRows.length === 0 ? (
        <EmptyState
          Icon={ShoppingCart}
          title={
            myOnly ? 'Nothing from your assigned suppliers needs ordering right now'
            : categoryFilters.length > 0 ? `Nothing in ${categoryFilters.join(', ')} needs ordering right now`
            : 'Nothing needs ordering at this site right now'
          }
          hint="Flag items as low or out of stock in the Stocktake tab and they'll show up here."
        />
      ) : (
        grouped.map(([groupKey, rows]) => (
          <div key={groupKey}>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
              {groupBy === 'category' ? <Tag size={12} className="text-gray-400" /> : <Truck size={12} className="text-gray-400" />}
              {groupKey}
              <span className="text-gray-400 font-normal normal-case tracking-normal">
                · {rows.length} item{rows.length === 1 ? '' : 's'}
              </span>
            </h3>
            <div className="card overflow-hidden">
              <table className="w-full text-sm table-fixed">
                <thead>
                  <tr className="border-b border-gray-100 bg-gray-50/80">
                    <th className="w-[34%] px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Item</th>
                    <th className="w-[22%] px-4 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">Status</th>
                    <th className="w-[14%] px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Order Qty</th>
                    <th className="w-[14%] px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Ordered</th>
                    <th className="w-[16%] px-4 py-3 text-center text-xs font-semibold text-gray-500 uppercase tracking-wider">Defer</th>
                  </tr>
                </thead>
                <tbody>
                  {withCategoryDividers(rows).map(({ row, isNewCategory, category }, idx) => {
                    const qty = row.order_qty ?? row.reference_order_qty ?? 0;
                    const sc = STATUS_CONFIG[row.current_status];
                    return (
                    <React.Fragment key={row.id}>
                      {groupBy === 'supplier' && isNewCategory && (
                        <tr>
                          <td colSpan={5} className={`px-4 ${idx === 0 ? '' : 'pt-2.5'} pb-1`}>
                            <div className="flex items-center gap-1.5">
                              <Tag size={10} className="text-gray-400 flex-shrink-0" />
                              <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider">{category}</span>
                              <span className="flex-1 h-px bg-gray-100" />
                            </div>
                          </td>
                        </tr>
                      )}
                      <tr className={`border-b border-gray-50 last:border-b-0 hover:bg-gray-50/70 transition-colors ${row.ordered ? 'opacity-50' : ''}`}>
                        <td className="px-4 py-3">
                          <div className="text-[15px] font-semibold text-gray-900">{row.item.name}</div>
                          <div className="text-xs text-gray-400">{row.item.sku} · {row.item.uom}</div>
                        </td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border whitespace-nowrap ${sc.bg} ${sc.text} ${sc.border}`}>
                            <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${sc.dot}`} />
                            {sc.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <EditableQty
                            value={qty}
                            isSet={row.order_qty !== null && row.order_qty !== undefined}
                            item={row.item}
                            onCommit={val => onUpdateOrderQty(row.id, val)}
                          />
                        </td>
                        <td className="px-4 py-3 text-center">
                          <input
                            type="checkbox"
                            checked={!!row.ordered}
                            onChange={e => onUpdateOrdered(row.id, e.target.checked)}
                            className="w-4 h-4 rounded border-gray-300 cursor-pointer accent-current"
                            style={{ color: 'var(--primary)' }}
                            title={row.ordered_at ? `Ordered ${new Date(row.ordered_at).toLocaleDateString('en-AU')}` : 'Confirm ordered for next delivery'}
                          />
                        </td>
                        <td className="px-4 py-3 text-center">
                          {(() => {
                            const isDeferred = row.deferred_until && row.deferred_until >= todayStr();
                            return (
                              <button
                                onClick={() => onUpdateDeferredUntil(row.id, isDeferred ? null : tomorrowStr())}
                                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium border transition-colors ${
                                  isDeferred
                                    ? 'bg-amber-100 text-amber-700 border-amber-200'
                                    : 'text-gray-400 border-transparent hover:text-gray-600 hover:bg-gray-100'
                                }`}
                                title={isDeferred
                                  ? `Deferred until ${row.deferred_until} — off the Order Status tab until then. Click to un-defer.`
                                  : "Defer to tomorrow — keeps this off the Order Status tab (and the 8pm email) without ordering it this cycle."}
                              >
                                <Clock size={12} />
                                {isDeferred ? 'Deferred' : 'Defer'}
                              </button>
                            );
                          })()}
                        </td>
                      </tr>
                    </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

// ── Agent View (Ordering) ────────────────────────────────────────────────────
// Read-only, machine-readable rendering of the same "needs ordering" data
// as the Standard Ordering view above -- for an AI browser agent (Claude
// in Chrome) to read directly, plus copy-to-clipboard export. Deliberately
// excludes rows already marked ordered (an agent shouldn't re-order
// something a human just confirmed) -- the Standard view keeps those
// visible/grayed out instead, since reconciliation stays there.

function resolveSearchUrl(template, supplierSku) {
  if (!template || !supplierSku) return '';
  return template.replace('{supplier_sku}', encodeURIComponent(supplierSku));
}

function groupBySupplierName(list) {
  const groups = {};
  for (const r of list) (groups[r.supplier] = groups[r.supplier] || []).push(r);
  return Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function orderLinesToCsv(lines) {
  const header = ['supplier', 'supplier_sku', 'product_name', 'order_qty', 'order_unit', 'pack_size', 'search_url'];
  const rows = lines.map(l => [l.supplier, l.supplierSku || '', l.productName, l.qty, l.unit, l.packSize, l.searchUrl]);
  return [header, ...rows].map(row => row.map(csvEscape).join(',')).join('\n');
}

function orderLinesToJson(lines) {
  return JSON.stringify(lines.map(l => ({
    order_line_id: l.orderLineId,
    supplier: l.supplier,
    supplier_sku: l.supplierSku,
    needs_sku: l.needsSku,
    product_name: l.productName,
    order_qty: l.qty,
    order_unit: l.unit,
    pack_size: l.packSize,
    search_url: l.searchUrl,
  })), null, 2);
}

function orderLinesToPromptText(lines) {
  return groupBySupplierName(lines).map(([supplier, rows]) => {
    const body = rows.map(l => `${l.qty} ${l.unit} — ${l.supplierSku || 'MISSING SKU'} (${l.productName})`).join('\n');
    return `${supplier}:\n${body}`;
  }).join('\n\n');
}

async function copyToClipboard(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  } catch (err) {
    toast.error('Copy failed — clipboard access blocked');
    console.error(err);
  }
}

// Builds the same task a person would type by hand into a fresh claude.ai
// chat, then hands it off via claude.ai/new?q= so the tab opens pre-filled
// and ready to send. Scoped to one supplier at a time, since each supplier
// is a separate portal/login for Claude to work in.
function buildAgentTaskPrompt(supplier, portalName, lines) {
  const header = `Place an order with ${supplier}${portalName ? ` via their ${portalName} portal` : ''}. `
    + `For each item below, use the search URL to find the matching product, verify it's the right match, `
    + `and add the specified quantity to the cart. Stop before checkout so I can review and confirm before you pay.`;
  const body = lines.map(l => {
    const parts = [`- ${l.qty} ${l.unit} — ${l.supplierSku || 'MISSING SKU (search by name)'} (${l.productName})`];
    if (l.searchUrl) parts.push(`  Search: ${l.searchUrl}`);
    return parts.join('\n');
  }).join('\n');
  return `${header}\n\n${body}`;
}

function openInClaude(promptText) {
  window.open(`https://claude.ai/new?q=${encodeURIComponent(promptText)}`, '_blank', 'noopener,noreferrer');
}

function AgentOrderTable({ supplier, portalName, agentOrderable, lines }) {
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <h3 className="text-sm font-semibold text-gray-800 flex items-center gap-2">
          {supplier}
          <span className="text-xs font-medium text-gray-400 bg-gray-100 rounded-full px-2 py-0.5">
            {lines.length} item{lines.length === 1 ? '' : 's'}
          </span>
        </h3>
        {agentOrderable && (
          <button
            onClick={() => openInClaude(buildAgentTaskPrompt(supplier, portalName, lines))}
            className="btn-ghost text-xs py-1 px-2 flex items-center gap-1.5"
          >
            <Bot size={13} /> Order via Claude
          </button>
        )}
      </div>
      <table className="w-full text-sm border border-gray-200">
        <thead>
          <tr className="border-b border-gray-200 bg-gray-50">
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Supplier</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Supplier SKU</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Product</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Qty</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Unit</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Pack Size</th>
            <th className="px-3 py-2 text-left font-semibold text-gray-600">Search URL</th>
          </tr>
        </thead>
        <tbody>
          {lines.map(l => (
            <tr
              key={l.orderLineId}
              className="border-b border-gray-100 last:border-b-0"
              data-order-line-id={l.orderLineId}
              data-supplier-sku={l.supplierSku || ''}
              data-qty={l.qty}
              data-unit={l.unit}
            >
              <td className="px-3 py-2">{l.supplier}</td>
              <td className="px-3 py-2">{l.supplierSku || '⚠ MISSING SKU'}</td>
              <td className="px-3 py-2">{l.productName}</td>
              <td className="px-3 py-2">{l.qty}</td>
              <td className="px-3 py-2">{l.unit}</td>
              <td className="px-3 py-2">{l.packSize}</td>
              <td className="px-3 py-2">{l.searchUrl}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AgentOrderingView({ items, sites, locations, selectedLocationId, onSelectLocation, supplierMetadata, urlState, onManageSupplierMetadata }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const [showAll, setShowAll] = useState(false);

  const metadataBySupplier = useMemo(() => {
    const map = new Map();
    for (const m of supplierMetadata) map.set(m.supplier, m);
    return map;
  }, [supplierMetadata]);

  const rows = useMemo(() => {
    return sites
      .filter(s => s.location_id === selectedLocationId && NEEDS_ORDER_STATUSES.includes(s.current_status) && !s.ordered)
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item)
      .map(r => {
        const supplier = r.supplier || 'No Supplier';
        const meta = metadataBySupplier.get(supplier);
        const { qty, unit } = resolveOrderQty(r.order_qty ?? r.reference_order_qty ?? 0, r.item);
        const hasSku = !!(r.supplier_code && r.supplier_code.trim());
        const supplierSku = hasSku ? r.supplier_code.trim() : null;
        return {
          orderLineId: r.id,
          supplier,
          supplierSku,
          needsSku: !hasSku,
          productName: r.item.name,
          qty,
          unit,
          packSize: r.item.pack_size ? `${trimNum(r.item.pack_size)} ${r.item.uom || ''}`.trim() : '',
          searchUrl: resolveSearchUrl(meta?.search_url_template, supplierSku),
          orderChannel: meta?.order_channel || 'email',
          category: r.item.category || '',
        };
      })
      .filter(r => !urlState.supplierSlug || slugify(r.supplier) === urlState.supplierSlug)
      .sort((a, b) =>
        a.supplier.localeCompare(b.supplier) ||
        a.category.localeCompare(b.category) ||
        a.productName.localeCompare(b.productName)
      );
  }, [sites, selectedLocationId, itemById, metadataBySupplier, urlState.supplierSlug]);

  const portalRows = useMemo(() => rows.filter(r => r.orderChannel === 'portal'), [rows]);
  const nonPortalRows = useMemo(() => rows.filter(r => r.orderChannel !== 'portal'), [rows]);
  const availableSuppliers = useMemo(() => [...new Set(rows.map(r => r.supplier))].sort(), [rows]);

  const exportLines = portalRows; // agent-orderable export never includes non-portal suppliers

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />
        <div className="flex items-center gap-2 flex-wrap">
          <OrderingViewSwitcher value={urlState.view} onChange={urlState.setView} />
          <select
            value={urlState.supplierSlug}
            onChange={e => urlState.setSupplierSlug(e.target.value)}
            className="input-base bg-white w-auto py-1.5 text-xs"
          >
            <option value="">All suppliers</option>
            {availableSuppliers.map(s => (
              <option key={s} value={slugify(s)}>{s}</option>
            ))}
          </select>
          <button
            onClick={() => setShowAll(a => !a)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all ${showAll ? 'tab-active' : 'tab-inactive'}`}
          >
            {showAll ? 'Showing all suppliers' : 'Portal suppliers only'}
          </button>
          <button onClick={onManageSupplierMetadata} className="btn-ghost text-xs py-1.5 px-2.5">
            Classify suppliers
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={() => copyToClipboard(orderLinesToCsv(exportLines), 'CSV')} className="btn-ghost text-xs py-1.5 px-2.5" disabled={exportLines.length === 0}>
          Copy CSV
        </button>
        <button onClick={() => copyToClipboard(orderLinesToJson(exportLines), 'JSON')} className="btn-ghost text-xs py-1.5 px-2.5" disabled={exportLines.length === 0}>
          Copy JSON
        </button>
        <button onClick={() => copyToClipboard(orderLinesToPromptText(exportLines), 'Prompt-ready text')} className="btn-ghost text-xs py-1.5 px-2.5" disabled={exportLines.length === 0}>
          Copy prompt-ready text
        </button>
      </div>

      {portalRows.length === 0 ? (
        <EmptyState Icon={ShoppingCart} title="Nothing needs ordering for this location/supplier." />
      ) : (
        <div className="space-y-4">
          {groupBySupplierName(portalRows).map(([supplier, lines]) => (
            <AgentOrderTable key={supplier} supplier={supplier} portalName={metadataBySupplier.get(supplier)?.portal_name} agentOrderable lines={lines} />
          ))}
        </div>
      )}

      {showAll && nonPortalRows.length > 0 && (
        <div className="space-y-4 pt-2 border-t-2 border-amber-200">
          <div className="flex items-center gap-2 pt-2">
            <AlertTriangle size={14} className="text-amber-500" />
            <h2 className="text-sm font-semibold text-amber-700">Non-portal suppliers — not agent-orderable (email/phone)</h2>
          </div>
          {groupBySupplierName(nonPortalRows).map(([supplier, lines]) => (
            <AgentOrderTable key={supplier} supplier={supplier} lines={lines} />
          ))}
        </div>
      )}

      <script type="application/json" id="agent-order-export">
        {orderLinesToJson(exportLines)}
      </script>
    </div>
  );
}

// ── Order Status Tab ─────────────────────────────────────────────────────────
// A single prioritized list, not a grid of colored tiles -- suppliers that
// need action carry real visual weight (an accent border, an icon, a plain-
// English count) and sit at the top; suppliers that don't need anything
// recede to quiet grey text at the bottom. The eye should land on what's
// wrong first, not have to scan a wall of equally-loud cards to find it.
//
// Placed and Confirmed are deliberately drawn differently (an outline
// clock vs a solid check) since Placed is still just a self-report -- the
// manual Ordered checkbox in the Ordering tab -- while Confirmed means the
// check-order-confirmations Edge Function actually matched a confirmation
// email at hello@itsrecess.com.au to that order. A supplier with no
// confirmation_email_match configured simply can't reach Confirmed here --
// it caps out at Placed, same as before that existed.

function supplierOrderStatus(needsOrderRows, isConfirmed) {
  if (needsOrderRows.length === 0) return 'ok';
  const orderedCount = needsOrderRows.filter(r => r.ordered).length;
  if (orderedCount === 0) return 'needed';
  if (orderedCount < needsOrderRows.length) return 'partial';
  return isConfirmed ? 'confirmed' : 'placed';
}

const ORDER_STATUS_PRIORITY = { needed: 0, partial: 1, placed: 2, confirmed: 3, ok: 4 };

function timeAgo(ms) {
  const diffMin = Math.round((Date.now() - ms) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function OrderStatusRow({ g }) {
  if (g.status === 'ok') {
    return (
      <div className="flex items-center justify-between px-4 py-2.5">
        <span className="text-sm text-gray-400">{g.supplier}</span>
        <span className="text-xs text-gray-300">
          {g.deferredCount > 0 ? `${g.deferredCount} item${g.deferredCount !== 1 ? 's' : ''} deferred to tomorrow` : 'Nothing to order'}
        </span>
      </div>
    );
  }
  if (g.status === 'needed' || g.status === 'partial') {
    const isPartial = g.status === 'partial';
    return (
      <div className={`flex items-center justify-between px-4 py-3 border-l-2 ${isPartial ? 'border-amber-400 bg-amber-50/50' : 'border-red-400 bg-red-50/50'}`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <AlertCircle size={15} className={`shrink-0 ${isPartial ? 'text-amber-500' : 'text-red-500'}`} />
          <span className="text-sm font-semibold text-gray-900 truncate">{g.supplier}</span>
        </div>
        <span className={`text-xs font-medium shrink-0 ml-3 ${isPartial ? 'text-amber-600' : 'text-red-600'}`}>
          {isPartial ? `${g.orderedCount} of ${g.needsOrderCount} ordered` : `Needs ordering · ${g.needsOrderCount} item${g.needsOrderCount !== 1 ? 's' : ''}`}
        </span>
      </div>
    );
  }
  if (g.status === 'placed') {
    return (
      <div className="flex items-center justify-between px-4 py-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <Clock size={14} className="text-gray-400 shrink-0" />
          <span className="text-sm text-gray-700 truncate">{g.supplier}</span>
        </div>
        <span className="text-xs text-gray-400 shrink-0 ml-3">Placed{g.latestOrderedAt ? ` · ${timeAgo(g.latestOrderedAt)}` : ''}</span>
      </div>
    );
  }
  return (
    <div className="px-4 py-2.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5 min-w-0">
          <CheckCircle2 size={14} className="text-emerald-500 shrink-0" />
          <span className="text-sm text-gray-500 truncate">{g.supplier}</span>
        </div>
        <span className="text-xs text-emerald-600 shrink-0 ml-3">Confirmed{g.latestConfirmationAt ? ` · ${timeAgo(g.latestConfirmationAt)}` : ''}</span>
      </div>
      {g.priceVariance && (
        <div className="flex items-center gap-1.5 mt-1 pl-[23px]">
          <AlertTriangle size={11} className="text-amber-500 shrink-0" />
          <span className="text-[11px] text-amber-600">
            Invoice ${g.priceVariance.invoiceTotal.toFixed(2)} vs expected ${g.priceVariance.expectedTotal.toFixed(2)}
          </span>
        </div>
      )}
    </div>
  );
}

// Flags a price variance only when there's enough signal to trust it: the
// confirmation actually auto-marked something, most of what it marked had
// a known cost to sum (otherwise "expected" is really "expected for half
// the order"), and the gap is bigger than normal rounding/pack-size noise
// ($10 or 10%, whichever is larger).
function priceVarianceFor(confirmation) {
  if (!confirmation) return null;
  const { invoice_total: invoiceTotal, expected_total: expectedTotal, auto_marked_count: autoMarkedCount, priced_item_count: pricedItemCount } = confirmation;
  if (invoiceTotal == null || expectedTotal == null || !autoMarkedCount) return null;
  if (pricedItemCount / autoMarkedCount < 0.6) return null;
  const diff = Math.abs(invoiceTotal - expectedTotal);
  if (diff <= Math.max(10, expectedTotal * 0.1)) return null;
  return { invoiceTotal, expectedTotal };
}

function OrderStatusTab({ items, sites, locations, selectedLocationId, onSelectLocation, orderConfirmations }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

  // Latest confirmation-email record seen per supplier, across every
  // location -- a Bidfood confirmation isn't location-specific. Keeps the
  // whole row (not just the timestamp) so price-variance fields travel
  // with it.
  const latestConfirmationBySupplier = useMemo(() => {
    const map = {};
    for (const c of orderConfirmations) {
      const t = new Date(c.received_at).getTime();
      const existing = map[c.supplier];
      if (!existing || t > existing.t) map[c.supplier] = { ...c, t };
    }
    return map;
  }, [orderConfirmations]);

  const supplierGroups = useMemo(() => {
    const today = todayStr();
    const isDeferred = r => r.deferred_until && r.deferred_until >= today;

    const rows = sites
      .filter(s => s.location_id === selectedLocationId)
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item);

    const groups = {};
    for (const r of rows) {
      const supplier = r.supplier || 'No Supplier';
      (groups[supplier] = groups[supplier] || []).push(r);
    }

    return Object.entries(groups)
      .map(([supplier, supplierRows]) => {
        const stockLowRows = supplierRows.filter(r => NEEDS_ORDER_STATUSES.includes(r.current_status));
        // Deferred rows are genuinely low but held out of this cycle's order
        // on purpose -- excluded from the urgency calc, not just hidden, so
        // a supplier with only deferred items reads as "nothing to order"
        // rather than staying red.
        const needsOrderRows = stockLowRows.filter(r => !isDeferred(r));
        const deferredCount = stockLowRows.length - needsOrderRows.length;
        const orderedAts = needsOrderRows.filter(r => r.ordered && r.ordered_at).map(r => new Date(r.ordered_at).getTime());
        const latestOrderedAt = orderedAts.length > 0 ? Math.max(...orderedAts) : null;
        const latestConfirmation = latestConfirmationBySupplier[supplier] ?? null;
        const latestConfirmationAt = latestConfirmation?.t ?? null;
        // A confirmation only counts if it's from the same day as this
        // cycle's order -- not "after", since for suppliers whose checkout
        // auto-emails a receipt (Blackforest, Fruitique, ...), the email
        // typically lands before anyone gets around to ticking the box in
        // here, not after. Same-day is still enough to rule out a leftover
        // email from a previous cycle wrongly confirming today's order,
        // because the nightly archive wipes ordered/ordered_at at midnight
        // -- latestOrderedAt can only ever be from today.
        const isConfirmed = latestOrderedAt != null && latestConfirmationAt != null
          && localDateStr(new Date(latestConfirmationAt)) === localDateStr(new Date(latestOrderedAt));
        return {
          supplier,
          status: supplierOrderStatus(needsOrderRows, isConfirmed),
          needsOrderCount: needsOrderRows.length,
          orderedCount: needsOrderRows.filter(r => r.ordered).length,
          deferredCount,
          latestOrderedAt,
          latestConfirmationAt: isConfirmed ? latestConfirmationAt : null,
          priceVariance: isConfirmed ? priceVarianceFor(latestConfirmation) : null,
        };
      })
      .sort((a, b) => ORDER_STATUS_PRIORITY[a.status] - ORDER_STATUS_PRIORITY[b.status] || a.supplier.localeCompare(b.supplier));
  }, [sites, selectedLocationId, itemById, latestConfirmationBySupplier]);

  const needsActionCount = useMemo(
    () => supplierGroups.filter(g => g.status === 'needed' || g.status === 'partial').length,
    [supplierGroups]
  );

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />
        {supplierGroups.length > 0 && (
          needsActionCount > 0 ? (
            <span className="text-sm font-semibold text-red-600">{needsActionCount} supplier{needsActionCount !== 1 ? 's' : ''} need{needsActionCount === 1 ? 's' : ''} ordering</span>
          ) : (
            <span className="text-sm text-gray-400">Everything's ordered</span>
          )
        )}
      </div>

      {supplierGroups.length === 0 ? (
        <EmptyState Icon={Truck} title="No suppliers yet for this location." />
      ) : (
        <div className="card overflow-hidden divide-y divide-gray-50">
          {supplierGroups.map(g => <OrderStatusRow key={g.supplier} g={g} />)}
        </div>
      )}
    </div>
  );
}

// ── History Tab ───────────────────────────────────────────────────────────────
// Read-only record of what got archived by the midnight job — grouped by
// the day it was ordered, then by supplier within that day.

function HistoryTab({ items, locations, orderHistory, selectedLocationId, onSelectLocation }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

  const locationRows = useMemo(() => {
    return orderHistory
      .filter(h => h.location_id === selectedLocationId)
      .map(h => ({ ...h, item: itemById.get(h.item_id) }))
      .filter(h => h.item);
  }, [orderHistory, selectedLocationId, itemById]);

  const groupedByDate = useMemo(() => {
    const groups = {};
    for (const row of locationRows) {
      (groups[row.ordered_date] = groups[row.ordered_date] || []).push(row);
    }
    return Object.entries(groups).sort(([a], [b]) => b.localeCompare(a));
  }, [locationRows]);

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  return (
    <div className="space-y-5 animate-fade-in">
      <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />

      {groupedByDate.length === 0 ? (
        <EmptyState
          Icon={History}
          title="No order history yet for this site"
          hint="Items ticked as ordered are archived here automatically each night."
        />
      ) : (
        groupedByDate.map(([date, rows]) => {
          const bySupplier = {};
          for (const row of rows) {
            const label = row.status_at_order === 'request_transfer' ? 'Internal Transfer' : (row.supplier || 'No Supplier');
            (bySupplier[label] = bySupplier[label] || []).push(row);
          }
          return (
            <div key={date}>
              <h3 className="text-sm font-semibold text-gray-800 mb-2 flex items-center gap-2">
                <History size={14} className="text-gray-400" />
                {formatHistoryDate(date)}
                <span className="text-xs font-normal text-gray-400">· {rows.length} item{rows.length !== 1 ? 's' : ''} ordered</span>
              </h3>
              <div className="card overflow-hidden divide-y divide-gray-50">
                {Object.entries(bySupplier).sort(([a], [b]) => a.localeCompare(b)).map(([supplier, supplierRows]) => (
                  <div key={supplier} className="px-4 py-3">
                    <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                      {supplier === 'Internal Transfer' ? <ArrowLeftRight size={11} /> : <Truck size={11} />}
                      {supplier}
                    </p>
                    <div className="space-y-1.5">
                      {supplierRows.map(row => {
                        const sc = STATUS_CONFIG[row.status_at_order] || STATUS_CONFIG.in_stock;
                        return (
                          <div key={row.id} className="flex items-center justify-between text-sm">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${sc.dot}`} />
                              <span className="text-gray-800 truncate">{row.item.name}</span>
                              <span className="text-xs text-gray-400 flex-shrink-0">{row.item.sku}</span>
                            </div>
                            <span className="text-gray-500 font-medium flex-shrink-0 ml-3">
                              {row.order_qty != null ? formatQtyHuman(row.order_qty, row.item.uom, row.reference_order_qty) : `— ${row.item.uom}`}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

// ── Insights Tab ─────────────────────────────────────────────────────────────
// Two views built purely from stock_order_history (no new schema): which
// items haven't been ordered in a while, and per-SKU volumes for a given
// week — both scoped to the selected site, matching how ordering itself
// is site-scoped.

function getWeekStart(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // 0 Sun .. 6 Sat
  const diff = (day === 0 ? -6 : 1) - day; // back to Monday
  d.setDate(d.getDate() + diff);
  return d;
}

function toISODate(d) {
  return d.toISOString().slice(0, 10);
}

function formatWeekRange(start) {
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const opts = { day: 'numeric', month: 'short' };
  return `${start.toLocaleDateString('en-AU', opts)} – ${end.toLocaleDateString('en-AU', opts)}`;
}

function sumQtyByItem(orderHistory, locationId, startISO, endISO) {
  const byItem = new Map();
  for (const row of orderHistory) {
    if (row.location_id !== locationId || row.ordered_date < startISO || row.ordered_date > endISO) continue;
    byItem.set(row.item_id, (byItem.get(row.item_id) || 0) + (row.order_qty || 0));
  }
  return byItem;
}

// Simple dark tooltip shared by both charts below — matches the pattern
// used in ToplineApp.jsx (ChartTooltip) but scoped to this file
// since these charts are single-series and need less machinery.
function InsightsTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div className="bg-gray-800 text-white text-xs rounded-lg px-3 py-2 shadow-elevated">
      <p className="font-medium mb-0.5">{label}</p>
      <p className="text-gray-300">{p.tooltipLabel}</p>
    </div>
  );
}

function InsightsTab({ items, sites, locations, orderHistory, selectedLocationId, onSelectLocation, lastOrderedByKey }) {
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const [weekOffset, setWeekOffset] = useState(0);

  const siteRows = useMemo(() => {
    return sites
      .filter(s => s.location_id === selectedLocationId)
      .map(s => ({ ...s, item: itemById.get(s.item_id) }))
      .filter(r => r.item);
  }, [sites, selectedLocationId, itemById]);

  // "N/A" items (never been through an R-Stock order cycle) aren't a
  // staleness signal — nothing to act on — so they're excluded here,
  // not just recolored.
  const staleRows = useMemo(() => {
    return siteRows
      .map(row => ({ row, info: lastOrderedInfo(row, lastOrderedByKey) }))
      .filter(({ info }) => !info.never && info.days >= 7)
      .sort((a, b) => b.info.days - a.info.days)
      .slice(0, 20);
  }, [siteRows, lastOrderedByKey]);

  // Trailing 8 weeks of ordering activity at this site — a count of order
  // lines rather than summed qty, since qty mixes incompatible units
  // (kg, L, units) across different SKUs and a summed total would be
  // meaningless.
  const trendWeeks = useMemo(() => {
    const thisWeekStart = getWeekStart(new Date());
    const weeks = [];
    for (let i = 7; i >= 0; i--) {
      const start = new Date(thisWeekStart);
      start.setDate(start.getDate() - i * 7);
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      const startISO = toISODate(start);
      const endISO = toISODate(end);
      const count = orderHistory.filter(h =>
        h.location_id === selectedLocationId && h.ordered_date >= startISO && h.ordered_date <= endISO
      ).length;
      weeks.push({
        label: start.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }),
        count,
        tooltipLabel: `${count} item${count !== 1 ? 's' : ''} ordered`,
      });
    }
    return weeks;
  }, [orderHistory, selectedLocationId]);

  const weekStart = useMemo(() => {
    const start = getWeekStart(new Date());
    start.setDate(start.getDate() + weekOffset * 7);
    return start;
  }, [weekOffset]);

  const weekEnd = useMemo(() => {
    const end = new Date(weekStart);
    end.setDate(end.getDate() + 6);
    return end;
  }, [weekStart]);

  const isCurrentWeek = weekOffset === 0;

  // Cut-off point for this week: for the current (in-progress) week that's
  // today, since order rows past today don't exist yet anyway; for a fully
  // elapsed past week it's the week's own end. Used to pull the *matching*
  // slice of last week rather than its full 7 days, so a Wednesday-afternoon
  // view compares against last Mon–Wed too, not last week's whole total.
  const cutoffDate = useMemo(() => {
    if (!isCurrentWeek) return weekEnd;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return today;
  }, [isCurrentWeek, weekEnd]);

  const prevWeekQtyByItem = useMemo(() => {
    const prevStart = new Date(weekStart);
    prevStart.setDate(prevStart.getDate() - 7);
    const prevCutoff = new Date(cutoffDate);
    prevCutoff.setDate(prevCutoff.getDate() - 7);
    return sumQtyByItem(orderHistory, selectedLocationId, toISODate(prevStart), toISODate(prevCutoff));
  }, [orderHistory, selectedLocationId, weekStart, cutoffDate]);

  // Full previous week (not narrowed to the matching cut-off) — used only
  // to tell a genuinely new SKU apart from one that simply hasn't been
  // ordered *yet* at this point in the week, e.g. it's always ordered on a
  // Thursday and today is only Tuesday. Both read as zero in the narrowed
  // comparison above, but only the first one is actually "new".
  const prevWeekFullQtyByItem = useMemo(() => {
    const prevStart = new Date(weekStart);
    prevStart.setDate(prevStart.getDate() - 7);
    const prevEnd = new Date(weekEnd);
    prevEnd.setDate(prevEnd.getDate() - 7);
    return sumQtyByItem(orderHistory, selectedLocationId, toISODate(prevStart), toISODate(prevEnd));
  }, [orderHistory, selectedLocationId, weekStart, weekEnd]);

  const weekVolumes = useMemo(() => {
    const startISO = toISODate(weekStart);
    const endISO = toISODate(weekEnd);
    const rows = orderHistory.filter(h =>
      h.location_id === selectedLocationId && h.ordered_date >= startISO && h.ordered_date <= endISO
    );
    const byItem = new Map();
    for (const row of rows) {
      const entry = byItem.get(row.item_id) || { qty: 0, times: 0, supplier: row.supplier };
      entry.qty += row.order_qty || 0;
      entry.times += 1;
      entry.supplier = row.supplier || entry.supplier;
      byItem.set(row.item_id, entry);
    }
    return [...byItem.entries()]
      .map(([itemId, entry]) => {
        const prevQty = prevWeekQtyByItem.get(itemId) || 0;
        const pctChange = prevQty > 0 ? ((entry.qty - prevQty) / prevQty) * 100 : null;
        // prevQty > 0: normal % change. prevQty === 0 but the item did have
        // orders somewhere in the full previous week: it just hasn't come
        // up yet at this point in the current week ('pending'), not new.
        // Only a total absence last week counts as genuinely new.
        const comparisonState = prevQty > 0 ? 'value' : (prevWeekFullQtyByItem.get(itemId) ? 'pending' : 'new');
        return { item: itemById.get(itemId), prevQty, pctChange, comparisonState, ...entry };
      })
      .filter(r => r.item)
      .sort((a, b) => b.qty - a.qty);
  }, [orderHistory, selectedLocationId, weekStart, weekEnd, itemById, prevWeekQtyByItem, prevWeekFullQtyByItem]);

  // Grouped by UoM so each item's bar is only ever scaled against other
  // items measured the same way — 12 tins of Tuna and 3kg of Roast Beef
  // aren't comparable numbers, so they never share a bar's 0-100% scale.
  // Groups are ordered by their own total qty, items within a group by
  // their own qty, both descending.
  const weekVolumesByUom = useMemo(() => {
    const groups = {};
    for (const r of weekVolumes) {
      (groups[r.item.uom] = groups[r.item.uom] || []).push(r);
    }
    return Object.entries(groups)
      .map(([uom, rows]) => ({
        uom,
        rows: [...rows].sort((a, b) => b.qty - a.qty),
        maxQty: Math.max(...rows.map(r => r.qty)),
        totalQty: rows.reduce((sum, r) => sum + r.qty, 0),
      }))
      .sort((a, b) => b.totalQty - a.totalQty);
  }, [weekVolumes]);

  if (locations.length === 0) {
    return <EmptyState Icon={MapPin} title="No locations set up yet" hint="Add a site in the Locations tab first." />;
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <LocationSwitcher locations={locations} selectedLocationId={selectedLocationId} onSelectLocation={onSelectLocation} />

      <div>
        <h3 className="text-sm font-semibold text-gray-800 mb-2 flex items-center gap-2">
          <AlertTriangle size={14} className="text-amber-500" />
          Needs Attention
          <span className="text-xs font-normal text-gray-400">· ordered 7+ days ago</span>
        </h3>
        {staleRows.length === 0 ? (
          <div className="card px-4 py-6 text-center text-sm text-gray-400">Everything at this site has been ordered recently. Nice.</div>
        ) : (
          <div className="card overflow-hidden divide-y divide-gray-50">
            {staleRows.map(({ row, info }) => {
              const tone = lastOrderedTone(info);
              return (
                <div key={row.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-gray-900 truncate">{row.item.name}</div>
                    <div className="text-xs text-gray-400">{row.item.sku} · {row.supplier || 'No Supplier'}</div>
                  </div>
                  <span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap flex-shrink-0 ${LAST_ORDERED_TONE_CLASSES[tone].bg} ${LAST_ORDERED_TONE_CLASSES[tone].text}`}>
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${LAST_ORDERED_TONE_CLASSES[tone].dot}`} />
                    {info.label}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold text-gray-800 mb-2 flex items-center gap-2">
          <TrendingUp size={14} className="text-gray-400" />
          Order Activity Trend
          <span className="text-xs font-normal text-gray-400">· items ordered per week, last 8 weeks</span>
        </h3>
        <div className="card p-4">
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={trendWeeks} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis dataKey="label" tick={CHART_TICK_STYLE} axisLine={false} tickLine={false} />
              <YAxis allowDecimals={false} tick={CHART_TICK_STYLE} axisLine={false} tickLine={false} width={28} />
              <Tooltip content={<InsightsTooltip />} />
              <Line type="monotone" dataKey="count" stroke={BRAND} strokeWidth={2.5} dot={{ r: 3, fill: BRAND, strokeWidth: 0 }} activeDot={{ r: 5 }} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div>
        <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
          <h3 className="text-sm font-semibold text-gray-800 flex items-center gap-2">
            <TrendingUp size={14} className="text-gray-400" />
            Weekly Volumes
            <span className="text-xs font-normal text-gray-400">· vs last week, same day</span>
          </h3>
          <div className="flex items-center gap-1.5">
            <button onClick={() => setWeekOffset(o => o - 1)} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500">
              <ChevronLeft size={15} />
            </button>
            <span className="text-xs font-medium text-gray-600 min-w-[150px] text-center">
              {isoWeekLabel(weekStart)} · {formatWeekRange(weekStart)}{isCurrentWeek && ' (this week)'}
            </span>
            <button
              onClick={() => setWeekOffset(o => Math.min(0, o + 1))}
              disabled={isCurrentWeek}
              className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500 disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <ChevronRight size={15} />
            </button>
          </div>
        </div>

        {weekVolumes.length === 0 ? (
          <EmptyState Icon={TrendingUp} title="Nothing ordered this week" hint="Volumes fill in each night as orders get archived." />
        ) : (
          <div className="card overflow-hidden divide-y divide-gray-50">
            {weekVolumesByUom.map(({ uom, rows, maxQty }) => (
              <div key={uom} className="px-4 py-3">
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2">{uom}</p>
                <div className="space-y-1.5">
                  {rows.map(r => {
                    const pct = maxQty > 0 ? (r.qty / maxQty) * 100 : 0;
                    const disp = humanQtyParts(r.qty, uom);
                    return (
                      <div key={r.item.id} className="flex items-center gap-3">
                        <div className="w-36 sm:w-44 flex-shrink-0 min-w-0">
                          <div className="text-sm font-medium text-gray-900 truncate">{r.item.name}</div>
                          <div className="text-[10px] text-gray-400 truncate">{r.item.sku} · {r.supplier || 'No Supplier'}</div>
                        </div>
                        <div className="flex-1 h-4 bg-gray-100 rounded-md overflow-hidden">
                          <div className="h-full rounded-md" style={{ width: `${pct}%`, backgroundColor: BRAND }} />
                        </div>
                        <div className="w-20 flex-shrink-0 text-right text-sm font-semibold text-gray-900">
                          {disp.value}{isPackUnit(disp.unit) ? ' x' : ''} <span className="font-normal text-gray-400 text-xs">{disp.unit}</span>
                        </div>
                        <div className="w-10 flex-shrink-0 text-right text-xs text-gray-400">{r.times}×</div>
                        <div className="w-14 flex-shrink-0 text-right">
                          {r.comparisonState === 'value' ? (
                            <span className={`inline-flex items-center gap-0.5 text-xs font-semibold ${r.pctChange >= 0 ? 'text-green-600' : 'text-red-500'}`}>
                              {r.pctChange >= 0 ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                              {Math.abs(r.pctChange).toFixed(0)}%
                            </span>
                          ) : r.comparisonState === 'pending' ? (
                            <span className="text-[10px] font-medium text-gray-400" title="Ordered last week, just not yet at this point in the week">–</span>
                          ) : (
                            <span className="text-[10px] font-medium text-blue-500" title="No orders in the previous week">New</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── CSV Import Modal ───────────────────────────────────────────────────────────

// Known category codes — shown as suggestions, but any code can be typed;
// new ones are just free text on the item, no schema change needed.
const CATEGORY_SUGGESTIONS = [
  { code: 'PCK', label: 'Packaging' },
  { code: 'DAI', label: 'Dairy' },
  { code: 'FZN', label: 'Frozen' },
  { code: 'PHF', label: 'Fruit & Veg' },
  { code: 'PTN', label: 'Protein' },
];

function CsvImportModal({ orgId, locations, onClose, onSave, defaultCategory = '' }) {
  const [locationId, setLocationId] = useState(locations[0]?.id || '');
  const [categoryDefault, setCategoryDefault] = useState(defaultCategory);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [importing, setImporting] = useState(false);
  const fileRef = useRef(null);

  function handleFile(file) {
    if (!file) return;
    setError(null);
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete(results) {
        const normalised = results.data.map(r => {
          const keys = Object.keys(r).reduce((acc, k) => { acc[k.toLowerCase().trim()] = r[k]; return acc; }, {});
          return {
            name:                (keys['item'] || keys['name'] || '').toString().trim(),
            reference_order_qty: parseFloat(keys['qty'] || keys['quantity'] || '0') || 0,
            uom:                 (keys['uom'] || keys['unit'] || 'units').toString().trim(),
            supplier:            (keys['supplier'] || '').toString().trim(),
            supplier_code:       (keys['supplier code'] || keys['supplier_code'] || keys['product code'] || keys['code'] || '').toString().trim(),
            category:            (keys['category'] || '').toString().trim(),
            description:         (keys['description'] || '').toString().trim(),
            units_per_carton:    parseFloat(keys['units per carton'] || keys['units_per_carton'] || keys['carton'] || '') || null,
          };
        }).filter(r => r.name);

        if (normalised.length === 0) {
          setError('No valid rows found. Ensure your CSV has an "Item" column.');
          return;
        }
        setPreview(normalised);
      },
      error(err) { setError('Could not parse CSV: ' + err.message); },
    });
  }

  async function handleImport() {
    if (!preview || !locationId) return;
    setImporting(true);
    try {
      const rows = preview.map(r => ({ ...r, category: r.category || categoryDefault || null }));
      await db.bulkImportStockItems(orgId, locationId, rows);
      toast.success(`Imported ${preview.length} items — matched to existing SKUs where names already exist`);
      onSave();
      onClose();
    } catch (err) {
      toast.error('Import failed: ' + (err.message || 'Unknown error'));
      console.error(err);
    } finally {
      setImporting(false);
    }
  }

  return (
    <Modal title="Bulk Upload Items" onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-4">
        <div>
          <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Site</label>
          <select
            value={locationId}
            onChange={e => setLocationId(e.target.value)}
            className="input-base bg-white"
          >
            {locations.map(loc => <option key={loc.id} value={loc.id}>{loc.name}</option>)}
          </select>
          <p className="text-xs text-gray-400 mt-1.5">Every row is assigned to this site. If an item with the same name already exists (e.g. uploaded for another site), it's reused — not duplicated.</p>
        </div>

        <div>
          <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Default Category (optional)</label>
          <input
            list="category-suggestions"
            value={categoryDefault}
            onChange={e => setCategoryDefault(e.target.value)}
            placeholder="e.g. PCK — applied to rows with no Category column"
            className="input-base"
          />
          <datalist id="category-suggestions">
            {CATEGORY_SUGGESTIONS.map(c => <option key={c.code} value={c.code}>{c.label}</option>)}
          </datalist>
          <p className="text-xs text-gray-400 mt-1.5">Used for any row that doesn't have its own Category column — handy for uploading a whole single-category list at once.</p>
        </div>

        <div className="rounded-xl p-3 text-xs space-y-1 border" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 6%, white)', borderColor: 'color-mix(in srgb, var(--primary) 18%, white)', color: 'var(--primary-dk)' }}>
          <p className="font-semibold">Expected columns:</p>
          <p>
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Item</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Qty</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>uOm</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Supplier</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Category</code> <span className="opacity-70">(optional)</span>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Supplier Code</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Description</code>{', '}
            <code className="px-1 rounded" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 14%, white)' }}>Units Per Carton</code> <span className="opacity-70">(all optional)</span>
          </p>
          <p className="opacity-80">SKU is assigned automatically — any SKU column in the file is ignored.</p>
        </div>

        {!preview ? (
          <div
            className="border-2 border-dashed border-gray-200 rounded-xl p-8 text-center cursor-pointer hover:bg-gray-50 transition-colors"
            onClick={() => fileRef.current?.click()}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); handleFile(e.dataTransfer.files[0]); }}
          >
            <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-3">
              <Upload size={20} className="text-gray-400" />
            </div>
            <p className="text-sm text-gray-500">Drop your CSV here or <span className="font-medium" style={{ color: 'var(--primary)' }}>browse</span></p>
            <input ref={fileRef} type="file" accept=".csv" className="hidden" onChange={e => handleFile(e.target.files[0])} />
          </div>
        ) : (
          <div>
            <p className="text-sm text-gray-600 mb-2 font-medium">{preview.length} rows ready to import</p>
            <div className="bg-gray-50 rounded-xl overflow-hidden max-h-48 overflow-y-auto border border-gray-100">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-gray-100">
                  <tr>
                    <th className="text-left px-3 py-2 text-gray-500">Item</th>
                    <th className="text-left px-3 py-2 text-gray-500">Qty</th>
                    <th className="text-left px-3 py-2 text-gray-500">uOm</th>
                    <th className="text-left px-3 py-2 text-gray-500">Supplier</th>
                    <th className="text-left px-3 py-2 text-gray-500">Category</th>
                    <th className="text-left px-3 py-2 text-gray-500">Units/Ctn</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {preview.map((r, i) => (
                    <tr key={i}>
                      <td className="px-3 py-1.5 font-medium text-gray-800">{r.name}</td>
                      <td className="px-3 py-1.5 text-gray-600">{r.reference_order_qty}</td>
                      <td className="px-3 py-1.5 text-gray-600">{r.uom}</td>
                      <td className="px-3 py-1.5 text-gray-500">{r.supplier || '—'}</td>
                      <td className="px-3 py-1.5 text-gray-500">{r.category || categoryDefault || '—'}</td>
                      <td className="px-3 py-1.5 text-gray-500">{r.units_per_carton ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <button onClick={() => setPreview(null)} className="mt-2 text-xs text-gray-400 hover:text-gray-600">
              Choose a different file
            </button>
          </div>
        )}

        {error && <p className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-lg px-3 py-2">{error}</p>}

        <div className="flex gap-2 pt-1">
          <button onClick={onClose} className="btn-secondary flex-1">
            Cancel
          </button>
          <button
            onClick={handleImport}
            disabled={!preview || !locationId || importing}
            className="btn-primary flex-1"
          >
            {importing ? 'Importing…' : `Import ${preview?.length ?? 0} items`}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Reorder mode ─────────────────────────────────────────────────────────────
// Manual per-category ordering for groupings alphabetical order can't
// express (e.g. keeping Rocket next to Cos, Chives next to Dill). Drag an
// item within its category to set stock_items.sort_order, which Stocktake
// and Ordering use as the tiebreaker (after category) when clustering a
// supplier's items.

function groupItemsByCategory(list) {
  const byCat = {};
  for (const item of list) {
    const cat = item.category || 'Uncategorized';
    (byCat[cat] = byCat[cat] || []).push(item);
  }
  for (const cat of Object.keys(byCat)) {
    byCat[cat].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || a.name.localeCompare(b.name));
  }
  return Object.entries(byCat).sort(([a], [b]) => a.localeCompare(b));
}

function ReorderView({ items, onRefresh }) {
  const [groups, setGroups] = useState(() => groupItemsByCategory(items));
  const [dragId, setDragId] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => { setGroups(groupItemsByCategory(items)); }, [items]);

  async function persistOrder(category, orderedItems) {
    setSaving(true);
    try {
      const changed = orderedItems
        .map((item, i) => ({ item, order: i * 10 }))
        .filter(({ item, order }) => (item.sort_order || 0) !== order);
      await Promise.all(changed.map(({ item, order }) => db.updateStockItem(item.id, { sort_order: order })));
      onRefresh();
    } catch (err) {
      toast.error('Failed to save order: ' + (err.message || 'unknown error'));
    } finally {
      setSaving(false);
    }
  }

  function moveItem(category, fromId, toId) {
    let reordered = null;
    setGroups(gs => gs.map(([cat, rows]) => {
      if (cat !== category) return [cat, rows];
      const fromIdx = rows.findIndex(r => r.id === fromId);
      const toIdx = rows.findIndex(r => r.id === toId);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return [cat, rows];
      const next = [...rows];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      reordered = next;
      return [cat, next];
    }));
    if (reordered) persistOrder(category, reordered);
  }

  return (
    <div className="space-y-5 animate-fade-in">
      <p className="text-xs text-gray-400 flex items-center gap-1.5">
        Drag items to arrange them within each category — this order carries through to the Stocktake and Ordering lists.
        {saving && <span className="text-gray-300">· Saving…</span>}
      </p>
      {groups.map(([category, rows]) => (
        <div key={category}>
          <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
            <Tag size={12} className="text-gray-400" />
            {category}
            <span className="text-xs font-normal text-gray-400 normal-case">· {rows.length} item{rows.length !== 1 ? 's' : ''}</span>
          </h3>
          <div className="card overflow-hidden divide-y divide-gray-50">
            {rows.map(item => (
              <div
                key={item.id}
                draggable
                onDragStart={() => setDragId(item.id)}
                onDragOver={e => e.preventDefault()}
                onDrop={e => {
                  e.preventDefault();
                  if (dragId && dragId !== item.id) moveItem(category, dragId, item.id);
                  setDragId(null);
                }}
                onDragEnd={() => setDragId(null)}
                className={`flex items-center gap-2.5 px-3 py-2 bg-white cursor-grab active:cursor-grabbing transition-opacity ${dragId === item.id ? 'opacity-40' : ''}`}
              >
                <GripVertical size={14} className="text-gray-300 flex-shrink-0" />
                <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-gray-100 text-gray-500 flex-shrink-0">{item.sku}</span>
                <span className="text-sm text-gray-900 truncate">{item.name}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Items Tab ──────────────────────────────────────────────────────────────────

const BLANK_ITEM = { name: '', category: '', uom: 'units', description: '', units_per_carton: '', pack_size: '', pack_cost: '', order_pack_label: '', direct_unit_cost: '' };

function ItemsTab({ items, sites, locations, orgId, onRefresh }) {
  const [showForm, setShowForm] = useState(false);
  const [showCsvImport, setShowCsvImport] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [form, setForm] = useState(BLANK_ITEM);
  const [siteAssignments, setSiteAssignments] = useState({}); // locationId -> { assigned, supplier, referenceOrderQty }
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState('list'); // 'list' | 'reorder'

  const sitesByItem = useMemo(() => {
    const map = new Map();
    sites.forEach(s => {
      if (!map.has(s.item_id)) map.set(s.item_id, []);
      map.get(s.item_id).push(s);
    });
    return map;
  }, [sites]);

  // Suggestions for the Supplier field, drawn from what's already in use —
  // free text stays flexible, but autocomplete steers toward the existing
  // name instead of a near-duplicate typo (e.g. "PNP" vs "Premier North
  // Pak" needing a manual fix later).
  const knownSuppliers = useMemo(
    () => [...new Set(sites.map(s => s.supplier).filter(Boolean))].sort(),
    [sites]
  );

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(i =>
      i.name.toLowerCase().includes(q) ||
      (i.sku || '').toLowerCase().includes(q) ||
      (i.category || '').toLowerCase().includes(q)
    );
  }, [items, search]);

  function blankAssignments() {
    const initial = {};
    locations.forEach(loc => { initial[loc.id] = { assigned: false, supplier: '', supplierCode: '', referenceOrderQty: 0, fulfilmentRoute: 'supplier', transferSourceLocationId: '', reorderTriggerLevel: 'low' }; });
    return initial;
  }

  function openAdd() {
    setEditingItem(null);
    setForm(BLANK_ITEM);
    setSiteAssignments(blankAssignments());
    setShowForm(true);
  }

  function openEdit(item) {
    setEditingItem(item);
    setForm({
      name: item.name,
      category: item.category || '',
      uom: item.uom || 'units',
      description: item.description || '',
      units_per_carton: item.units_per_carton ?? '',
      pack_size: item.pack_size ?? '',
      pack_cost: item.pack_cost ?? '',
      order_pack_label: item.order_pack_label ?? '',
      direct_unit_cost: item.direct_unit_cost ?? '',
    });
    const initial = blankAssignments();
    (sitesByItem.get(item.id) || []).forEach(s => {
      initial[s.location_id] = {
        assigned: true,
        supplier: s.supplier || '',
        supplierCode: s.supplier_code || '',
        referenceOrderQty: s.reference_order_qty ?? 0,
        fulfilmentRoute: s.fulfilment_route || 'supplier',
        transferSourceLocationId: s.transfer_source_location_id || '',
        reorderTriggerLevel: s.reorder_trigger_level || 'low',
      };
    });
    setSiteAssignments(initial);
    setShowForm(true);
  }

  async function save() {
    if (!form.name.trim()) { toast.error('Name is required'); return; }
    setSaving(true);
    try {
      const payload = {
        ...form,
        description: form.description || null,
        units_per_carton: form.units_per_carton === '' ? null : parseFloat(form.units_per_carton),
        pack_size: form.pack_size === '' ? null : parseFloat(form.pack_size),
        pack_cost: form.pack_cost === '' ? null : parseFloat(form.pack_cost),
        order_pack_label: form.order_pack_label.trim() || null,
        direct_unit_cost: form.direct_unit_cost === '' ? null : parseFloat(form.direct_unit_cost),
      };
      let item = editingItem;
      if (editingItem) {
        await db.updateStockItem(editingItem.id, payload);
      } else {
        item = await db.createStockItem(orgId, payload);
      }

      const previouslyAssigned = editingItem ? new Set((sitesByItem.get(editingItem.id) || []).map(s => s.location_id)) : new Set();
      await Promise.all(locations.map(loc => {
        const a = siteAssignments[loc.id];
        if (a?.assigned) {
          return db.assignItemToSite(orgId, item.id, loc.id, {
            supplier: a.supplier,
            supplierCode: a.supplierCode,
            referenceOrderQty: parseFloat(a.referenceOrderQty) || 0,
            fulfilmentRoute: a.fulfilmentRoute,
            transferSourceLocationId: a.transferSourceLocationId || null,
            reorderTriggerLevel: a.reorderTriggerLevel,
          });
        } else if (previouslyAssigned.has(loc.id)) {
          return db.unassignItemFromSite(item.id, loc.id);
        }
        return null;
      }));

      toast.success(editingItem ? 'Item updated' : 'Item added');
      setShowForm(false);
      onRefresh();
    } catch (err) {
      toast.error('Failed to save item: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  async function remove(itemId) {
    if (!window.confirm('Delete this item from the catalog? It will be removed from every site.')) return;
    try {
      await db.deleteStockItem(itemId);
      toast.success('Item deleted');
      onRefresh();
    } catch (err) {
      toast.error('Failed to delete item: ' + (err.message || 'unknown error'));
      console.error(err);
    }
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <p className="text-sm text-gray-500 whitespace-nowrap">
            {filteredItems.length} item{filteredItems.length !== 1 ? 's' : ''}
            {search && filteredItems.length !== items.length && <span className="text-gray-400"> of {items.length}</span>}
          </p>
          <SearchInput value={search} onChange={setSearch} placeholder="Search items, SKU, category…" />
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setMode(m => m === 'reorder' ? 'list' : 'reorder')}
            className={mode === 'reorder' ? 'btn-primary flex items-center gap-1.5' : 'btn-ghost border border-gray-200 flex items-center gap-1.5'}
          >
            {mode === 'reorder' ? <Check size={14} /> : <ArrowUpDown size={14} />}
            {mode === 'reorder' ? 'Done Reordering' : 'Reorder'}
          </button>
          <button
            onClick={() => setShowCsvImport(true)}
            disabled={locations.length === 0}
            className="btn-ghost border border-gray-200 flex items-center gap-1.5 disabled:opacity-40"
          >
            <Upload size={14} />
            Bulk Upload
          </button>
          <button
            onClick={openAdd}
            className="btn-primary flex items-center gap-1.5"
          >
            <Plus size={14} />
            Add Item
          </button>
        </div>
      </div>

      {mode === 'reorder' ? (
        <ReorderView items={items} onRefresh={onRefresh} />
      ) : filteredItems.length === 0 ? (
        <EmptyState
          Icon={search ? Search : Package}
          title={search ? `No items match "${search}"` : 'No items yet'}
          hint={search ? 'Try a different name, SKU, or category.' : 'Add one or bulk-upload a CSV.'}
        />
      ) : (
        <div className="card overflow-hidden divide-y divide-gray-50">
          {filteredItems.map(item => {
            const itemSites = sitesByItem.get(item.id) || [];
            return (
              <div key={item.id} className="flex items-center gap-3 px-4 py-3 hover:bg-gray-50/70 transition-colors">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">{item.sku}</span>
                    <span className="text-sm font-medium text-gray-900">{item.name}</span>
                    {item.category && <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-500">{item.category}</span>}
                    {item.cost_per_uom != null && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-green-50 text-green-700 font-medium">${Number(item.cost_per_uom).toFixed(4)}/{item.uom}</span>
                    )}
                    {item.order_pack_label && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-medium">ordered by {item.order_pack_label}</span>
                    )}
                  </div>
                  <div className="text-xs text-gray-400 mt-1 flex items-center gap-1.5 flex-wrap">
                    <span>{item.uom}</span>
                    {item.units_per_carton && <span>· {item.units_per_carton}/carton</span>}
                    {itemSites.length === 0 ? (
                      <span className="text-amber-500">· not assigned to any site</span>
                    ) : itemSites.map(s => {
                      const loc = locations.find(l => l.id === s.location_id);
                      return (
                        <span
                          key={s.id}
                          className="px-1.5 py-0.5 rounded flex items-center gap-1"
                          style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 8%, white)', color: 'var(--primary-dk)' }}
                        >
                          <MapPin size={10} />{loc?.name || '—'}{s.supplier ? ` · ${s.supplier}` : ''}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button onClick={() => openEdit(item)} className="p-1.5 text-gray-400 hover:text-orange-600 hover:bg-orange-50 rounded-lg transition-colors" title="Edit">
                    <Edit2 size={13} />
                  </button>
                  <button onClick={() => remove(item.id)} className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Delete">
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {showForm && (
        <Modal title={editingItem ? 'Edit Item' : 'Add Item'} onClose={() => setShowForm(false)} maxWidth="max-w-lg">
          <div className="space-y-4">
            {editingItem && (
              <div className="text-xs text-gray-400">SKU: <span className="font-mono">{editingItem.sku}</span></div>
            )}
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Name *</label>
              <input
                type="text" value={form.name} autoFocus
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Full Cream Milk 10L"
                className="input-base"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Category</label>
                <input
                  type="text" value={form.category}
                  onChange={e => setForm(f => ({ ...f, category: e.target.value }))}
                  placeholder="Optional"
                  className="input-base"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">UoM</label>
                <input
                  type="text" value={form.uom}
                  onChange={e => setForm(f => ({ ...f, uom: e.target.value }))}
                  placeholder="units, kg, L…"
                  className="input-base"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Description</label>
                <input
                  type="text" value={form.description}
                  onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
                  placeholder="Optional — supplier spec"
                  className="input-base"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Units / Carton</label>
                <input
                  type="number" min="0" step="any" value={form.units_per_carton}
                  onChange={e => setForm(f => ({ ...f, units_per_carton: e.target.value }))}
                  placeholder="Optional"
                  className="input-base"
                />
              </div>
            </div>

            <div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Pack Size ({form.uom || 'unit'})</label>
                  <input
                    type="number" min="0" step="any" value={form.pack_size}
                    onChange={e => setForm(f => ({ ...f, pack_size: e.target.value }))}
                    placeholder="e.g. 1000"
                    className="input-base"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Pack Cost ($)</label>
                  <input
                    type="number" min="0" step="any" value={form.pack_cost}
                    onChange={e => setForm(f => ({ ...f, pack_cost: e.target.value }))}
                    placeholder="e.g. 12.50"
                    className="input-base"
                  />
                </div>
              </div>
              <p className="text-xs text-gray-400 mt-1.5">
                What one pack/carton costs and how much it holds, in the UoM above — used to calculate cost per {form.uom || 'unit'} for R-Recipe.
                {form.pack_size && form.pack_cost && parseFloat(form.pack_size) > 0 && (
                  <span className="font-medium text-gray-600"> ${(parseFloat(form.pack_cost) / parseFloat(form.pack_size)).toFixed(4)} / {form.uom || 'unit'}</span>
                )}
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Direct Unit Cost ($) <span className="text-gray-400 font-normal">optional</span></label>
              <input
                type="number" min="0" step="any" value={form.direct_unit_cost}
                onChange={e => setForm(f => ({ ...f, direct_unit_cost: e.target.value }))}
                placeholder="e.g. 1.50"
                className="input-base max-w-[calc(50%-0.375rem)]"
              />
              <p className="text-xs text-gray-400 mt-1.5">
                For 3rd-party resale items sold as a single unit (e.g. a bottled drink bought by the case) — skip the pack-size math above and just say what one unit costs you. Overrides Pack Size/Pack Cost for R-Recipe when set.
                {form.direct_unit_cost !== '' && (
                  <span className="font-medium text-gray-600"> ${parseFloat(form.direct_unit_cost || 0).toFixed(4)} / {form.uom || 'unit'}</span>
                )}
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Ordered By (optional)</label>
              <input
                type="text" value={form.order_pack_label}
                onChange={e => setForm(f => ({ ...f, order_pack_label: e.target.value }))}
                placeholder="e.g. tray, box — leave blank to order in the UoM above"
                className="input-base"
              />
              <p className="text-xs text-gray-400 mt-1.5">
                For items bought as a whole tray/box rather than by weight (e.g. avocados, eggs) — Stocktake and Ordering show &amp; edit a pack count ("2 trays") instead of {form.pack_size || '1000'}{form.uom || 'g'}. R-Recipe and order history still use the UoM/Pack Size above, unaffected.
              </p>
            </div>

            <datalist id="supplier-suggestions">
              {knownSuppliers.map(s => <option key={s} value={s} />)}
            </datalist>

            {locations.length === 0 ? (
              <p className="text-xs text-amber-600 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                No sites yet — add one in the Locations tab, then come back to assign this item.
              </p>
            ) : (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-2">Sites carrying this item</label>
                <div className="space-y-2">
                  {locations.map(loc => {
                    const a = siteAssignments[loc.id] || { assigned: false, supplier: '', supplierCode: '', referenceOrderQty: 0, fulfilmentRoute: 'supplier', transferSourceLocationId: '', reorderTriggerLevel: 'low' };
                    return (
                      <div
                        key={loc.id}
                        className="border rounded-lg p-2.5 transition-colors"
                        style={a.assigned ? { borderColor: 'color-mix(in srgb, var(--primary) 30%, white)', backgroundColor: 'color-mix(in srgb, var(--primary) 5%, white)' } : { borderColor: '#e5e7eb' }}
                      >
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={a.assigned}
                            onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, assigned: e.target.checked } }))}
                            className="w-4 h-4 rounded border-gray-300"
                            style={{ accentColor: 'var(--primary)' }}
                          />
                          <span className="text-sm font-medium text-gray-800">{loc.name}</span>
                        </label>
                        {a.assigned && (
                          <div className="grid grid-cols-2 gap-2 mt-2 pl-6">
                            <div>
                              <span className="text-xs text-gray-500">Supplier</span>
                              <input
                                type="text" value={a.supplier}
                                onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, supplier: e.target.value } }))}
                                placeholder="Optional"
                                list="supplier-suggestions"
                                className="input-base py-1.5"
                              />
                            </div>
                            <div>
                              <span className="text-xs text-gray-500">Supplier Code</span>
                              <input
                                type="text" value={a.supplierCode}
                                onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, supplierCode: e.target.value } }))}
                                placeholder="Optional"
                                className="input-base py-1.5"
                              />
                            </div>
                            <div className="col-span-2">
                              <span className="text-xs text-gray-500">Reference Qty</span>
                              <input
                                type="number" min="0" step="any" value={a.referenceOrderQty}
                                onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, referenceOrderQty: e.target.value } }))}
                                className="input-base py-1.5"
                              />
                            </div>
                            <div>
                              <span className="text-xs text-gray-500">Replenish via</span>
                              <select
                                value={a.fulfilmentRoute}
                                onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, fulfilmentRoute: e.target.value, transferSourceLocationId: e.target.value === 'supplier' ? '' : a.transferSourceLocationId } }))}
                                className="input-base py-1.5 bg-white"
                              >
                                <option value="supplier">Supplier order</option>
                                <option value="transfer">Transfer from another site</option>
                              </select>
                            </div>
                            <div>
                              <span className="text-xs text-gray-500">Flags Stock Check at</span>
                              <select
                                value={a.reorderTriggerLevel}
                                onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, reorderTriggerLevel: e.target.value } }))}
                                className="input-base py-1.5 bg-white"
                              >
                                {LEVELS.map(l => <option key={l.id} value={l.id}>{l.label} or below</option>)}
                              </select>
                            </div>
                            {a.fulfilmentRoute === 'transfer' && (
                              <div className="col-span-2">
                                <span className="text-xs text-gray-500">Usual transfer source</span>
                                <select
                                  value={a.transferSourceLocationId}
                                  onChange={e => setSiteAssignments(s => ({ ...s, [loc.id]: { ...a, transferSourceLocationId: e.target.value } }))}
                                  className="input-base py-1.5 bg-white"
                                >
                                  <option value="">Select a site…</option>
                                  {locations.filter(l => l.id !== loc.id).map(l => (
                                    <option key={l.id} value={l.id}>{l.name}</option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex gap-2 pt-2">
              <button onClick={save} disabled={saving} className="btn-primary flex-1">
                {saving ? 'Saving…' : editingItem ? 'Update' : 'Add Item'}
              </button>
              <button onClick={() => setShowForm(false)} className="btn-secondary">
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}

      {showCsvImport && (
        <CsvImportModal
          orgId={orgId}
          locations={locations}
          onClose={() => setShowCsvImport(false)}
          onSave={onRefresh}
        />
      )}
    </div>
  );
}

// ── Groups Tab ───────────────────────────────────────────────────────────────
// Admin-curated, named SKU checklists for the mobile Stock Check page (e.g.
// "Bus Stop", "FOH") -- independent of category, since category is a broad
// supplier/accounting code, not a role-based checklist.

function GroupsTab({ groups, items, components, orgId, onRefresh }) {
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [editingGroup, setEditingGroup] = useState(null);
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const componentById = useMemo(() => new Map(components.map(c => [c.id, c])), [components]);

  async function add() {
    if (!name.trim()) { toast.error('Name is required'); return; }
    setSaving(true);
    try {
      await db.createSkuGroup(orgId, name.trim());
      toast.success('Group added');
      setName('');
      setShowAdd(false);
      onRefresh();
    } catch (err) {
      toast.error('Failed to add group: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  async function toggleActive(group) {
    try {
      await db.updateSkuGroup(group.id, { active: !group.active });
      onRefresh();
    } catch (err) {
      toast.error('Failed to update group: ' + (err.message || 'unknown error'));
    }
  }

  async function rename(group) {
    const next = window.prompt('Rename group', group.name);
    if (next === null || !next.trim() || next.trim() === group.name) return;
    try {
      await db.updateSkuGroup(group.id, { name: next.trim() });
      onRefresh();
    } catch (err) {
      toast.error('Failed to rename group: ' + (err.message || 'unknown error'));
    }
  }

  async function remove(group) {
    if (!window.confirm(`Delete "${group.name}"? Staff will no longer see this checklist.`)) return;
    try {
      await db.deleteSkuGroup(group.id);
      toast.success('Group deleted');
      onRefresh();
    } catch (err) {
      toast.error('Failed to delete group: ' + (err.message || 'unknown error'));
    }
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">
          {groups.length} group{groups.length !== 1 ? 's' : ''} — shown to staff on the mobile Stock Check page
        </p>
        <button onClick={() => setShowAdd(true)} className="btn-primary flex items-center gap-1.5">
          <Plus size={14} />
          New Group
        </button>
      </div>

      {groups.length === 0 ? (
        <EmptyState Icon={Layers} title="No groups yet" hint='Create a checklist like "Bus Stop" or "FOH" for staff to run through on the mobile Stock Check page.' />
      ) : (
        <div className="card overflow-hidden divide-y divide-gray-50">
          {groups.map(group => (
            <div key={group.id} className="flex items-center justify-between px-4 py-3 hover:bg-gray-50/70 transition-colors">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 10%, white)' }}>
                  <Layers size={15} style={{ color: 'var(--primary)' }} />
                </div>
                <div className="min-w-0">
                  <div className={`text-sm font-medium truncate ${group.active ? 'text-gray-900' : 'text-gray-400 line-through'}`}>{group.name}</div>
                  <div className="text-xs text-gray-400">{group.items.length} item{group.items.length !== 1 ? 's' : ''}</div>
                </div>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                <button onClick={() => setEditingGroup(group)} className="px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 transition-colors">
                  Edit Items
                </button>
                <button onClick={() => rename(group)} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors" title="Rename">
                  <Edit2 size={13} />
                </button>
                <button onClick={() => toggleActive(group)} className="px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 transition-colors">
                  {group.active ? 'Deactivate' : 'Activate'}
                </button>
                <button onClick={() => remove(group)} className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors">
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showAdd && (
        <Modal title="New Group" onClose={() => setShowAdd(false)}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Name</label>
              <input
                autoFocus value={name}
                onChange={e => setName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && add()}
                placeholder='e.g. "Bus Stop", "FOH"'
                className="input-base"
              />
            </div>
            <div className="flex gap-2">
              <button onClick={add} disabled={saving} className="btn-primary flex-1">
                {saving ? 'Adding…' : 'Add'}
              </button>
              <button onClick={() => setShowAdd(false)} className="btn-secondary flex-1">Cancel</button>
            </div>
          </div>
        </Modal>
      )}

      {editingGroup && (
        <GroupItemsModal
          group={editingGroup}
          items={items}
          itemById={itemById}
          components={components}
          componentById={componentById}
          onClose={() => setEditingGroup(null)}
          onSaved={() => { setEditingGroup(null); onRefresh(); }}
        />
      )}
    </div>
  );
}

// Full-replace editor for one group's ordered SKU list -- a search+add
// picker above, the current ordered list (with up/down reorder and
// remove) below. Nothing is written until Save, consistent with keeping
// edits explicit rather than saving on every tap.
function GroupItemsModal({ group, items, itemById, components, componentById, onClose, onSaved }) {
  // A ref is { kind: 'item' | 'component', id } -- a group can mix stock
  // SKUs with prepared recipe_components (e.g. BOH's Caesar Dressing).
  const [orderedRefs, setOrderedRefs] = useState(() => group.items.map(gi => (
    gi.component_id ? { kind: 'component', id: gi.component_id } : { kind: 'item', id: gi.item_id }
  )));
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);

  const activeItems = useMemo(() => items.filter(i => i.active), [items]);
  const activeComponents = useMemo(() => components.filter(c => c.active), [components]);
  const selectedSet = useMemo(() => new Set(orderedRefs.map(r => `${r.kind}:${r.id}`)), [orderedRefs]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const itemPool = activeItems
      .filter(i => !selectedSet.has(`item:${i.id}`))
      .map(i => ({ kind: 'item', id: i.id, name: i.name, sku: i.sku }));
    const componentPool = activeComponents
      .filter(c => !selectedSet.has(`component:${c.id}`))
      .map(c => ({ kind: 'component', id: c.id, name: c.name, sku: null }));
    const pool = [...itemPool, ...componentPool];
    if (!q) return pool.slice(0, 30);
    return pool.filter(i => i.name.toLowerCase().includes(q) || (i.sku || '').toLowerCase().includes(q)).slice(0, 30);
  }, [activeItems, activeComponents, selectedSet, query]);

  function addRef(kind, id) {
    setOrderedRefs(prev => [...prev, { kind, id }]);
  }
  function removeRef(kind, id) {
    setOrderedRefs(prev => prev.filter(r => !(r.kind === kind && r.id === id)));
  }
  function move(index, dir) {
    setOrderedRefs(prev => {
      const next = [...prev];
      const target = index + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  async function save() {
    setSaving(true);
    try {
      await db.setSkuGroupItems(group.id, orderedRefs);
      toast.success('Group updated');
      onSaved();
    } catch (err) {
      toast.error('Failed to save group: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={`Edit "${group.name}"`} onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-4">
        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1">Add a SKU or component</label>
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search by name or SKU…"
              className="input-base pl-8"
            />
          </div>
          {query && (
            <div className="mt-1.5 max-h-40 overflow-y-auto border border-gray-100 rounded-lg divide-y divide-gray-50">
              {results.length === 0 ? (
                <div className="px-3 py-2 text-xs text-gray-400">No matches</div>
              ) : results.map(i => (
                <button
                  key={`${i.kind}:${i.id}`}
                  type="button"
                  onClick={() => { addRef(i.kind, i.id); setQuery(''); }}
                  className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 flex items-center justify-between gap-2"
                >
                  <span className="font-medium text-gray-900 truncate">{i.name}</span>
                  <span className="text-xs text-gray-400 shrink-0">{i.kind === 'component' ? 'Component' : i.sku}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div>
          <label className="block text-xs font-medium text-gray-700 mb-1.5">
            {orderedRefs.length} item{orderedRefs.length !== 1 ? 's' : ''} in this group
          </label>
          {orderedRefs.length === 0 ? (
            <p className="text-xs text-gray-400 py-3">Search above to add SKUs or components.</p>
          ) : (
            <div className="border border-gray-100 rounded-lg divide-y divide-gray-50 max-h-72 overflow-y-auto">
              {orderedRefs.map((ref, idx) => {
                const subject = ref.kind === 'component' ? componentById.get(ref.id) : itemById.get(ref.id);
                if (!subject) return null;
                return (
                  <div key={`${ref.kind}:${ref.id}`} className="flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-gray-900 truncate">{subject.name}</div>
                      <div className="text-xs text-gray-400">{ref.kind === 'component' ? 'Component' : subject.sku} · {subject.uom}</div>
                    </div>
                    <div className="flex items-center gap-0.5 flex-shrink-0">
                      <button onClick={() => move(idx, -1)} disabled={idx === 0} className="p-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 disabled:hover:text-gray-400 transition-colors">
                        <ChevronUp size={14} />
                      </button>
                      <button onClick={() => move(idx, 1)} disabled={idx === orderedRefs.length - 1} className="p-1 text-gray-400 hover:text-gray-700 disabled:opacity-30 disabled:hover:text-gray-400 transition-colors">
                        <ChevronDown size={14} />
                      </button>
                      <button onClick={() => removeRef(ref.kind, ref.id)} className="p-1 text-gray-400 hover:text-red-500 transition-colors">
                        <X size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex gap-2">
          <button onClick={save} disabled={saving} className="btn-primary flex-1">
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button onClick={onClose} className="btn-secondary flex-1">Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

// ── Locations Tab ────────────────────────────────────────────────────────────

function LocationsTab({ locations, orgId, onRefresh }) {
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);

  async function add() {
    if (!name.trim()) { toast.error('Name is required'); return; }
    setSaving(true);
    try {
      await db.createLocation(orgId, name.trim());
      toast.success('Location added');
      setName('');
      setShowAdd(false);
      onRefresh();
    } catch (err) {
      toast.error('Failed to add location: ' + (err.message || 'unknown error'));
      console.error(err);
    } finally {
      setSaving(false);
    }
  }

  async function toggleActive(loc) {
    try {
      await db.updateLocation(loc.id, { active: !loc.active });
      onRefresh();
    } catch (err) {
      toast.error('Failed to update location: ' + (err.message || 'unknown error'));
    }
  }

  async function remove(locId) {
    if (!window.confirm('Delete this location? Items assigned only to this site will lose that assignment.')) return;
    try {
      await db.deleteLocation(locId);
      toast.success('Location deleted');
      onRefresh();
    } catch (err) {
      toast.error('Failed to delete location: ' + (err.message || 'unknown error'));
    }
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-500">{locations.length} location{locations.length !== 1 ? 's' : ''}</p>
        <button
          onClick={() => setShowAdd(true)}
          className="btn-primary flex items-center gap-1.5"
        >
          <Plus size={14} />
          Add Location
        </button>
      </div>

      {locations.length === 0 ? (
        <EmptyState Icon={MapPin} title="No locations yet" hint='Add your first site (e.g. "Crown St", "Bourke St").' />
      ) : (
        <div className="card overflow-hidden divide-y divide-gray-50">
          {locations.map(loc => (
            <div key={loc.id} className="flex items-center justify-between px-4 py-3 hover:bg-gray-50/70 transition-colors">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg flex items-center justify-center" style={{ backgroundColor: 'color-mix(in srgb, var(--primary) 10%, white)' }}>
                  <MapPin size={15} style={{ color: 'var(--primary)' }} />
                </div>
                <span className={`text-sm font-medium ${loc.active ? 'text-gray-900' : 'text-gray-400 line-through'}`}>{loc.name}</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => toggleActive(loc)}
                  className="px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 transition-colors"
                >
                  {loc.active ? 'Deactivate' : 'Activate'}
                </button>
                <button onClick={() => remove(loc.id)} className="p-1.5 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors">
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showAdd && (
        <Modal title="Add Location" onClose={() => setShowAdd(false)}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Name</label>
              <input
                autoFocus value={name}
                onChange={e => setName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && add()}
                placeholder="e.g. Crown St, Bourke St"
                className="input-base"
              />
            </div>
            <div className="flex gap-2">
              <button onClick={add} disabled={saving} className="btn-primary flex-1">
                {saving ? 'Adding…' : 'Add'}
              </button>
              <button onClick={() => setShowAdd(false)} className="btn-secondary">
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function StockApp({ user, org }) {
  const [activeTab, setActiveTab] = useState('items');
  const [locations, setLocations] = useState([]);
  const [items, setItems] = useState([]);
  const [sites, setSites] = useState([]);
  const [orderHistory, setOrderHistory] = useState([]);
  const [orderConfirmations, setOrderConfirmations] = useState([]);
  const [supplierAssignments, setSupplierAssignments] = useState([]);
  const [supplierMetadata, setSupplierMetadata] = useState([]);
  const [orgMembers, setOrgMembers] = useState([]);
  const [showAssignmentsModal, setShowAssignmentsModal] = useState(false);
  const [showSupplierMetadataModal, setShowSupplierMetadataModal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedLocationId, setSelectedLocationId] = useState(null);
  const [skuGroups, setSkuGroups] = useState([]);
  const [recipeComponents, setRecipeComponents] = useState([]);
  const [componentFlags, setComponentFlags] = useState([]); // flagged component_sites rows

  useEffect(() => { loadData(); }, [org?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function loadData() {
    if (!org?.id) return;
    setLoading(true);
    try {
      const [locs, stockItems, itemSites, history, confirmations, assignments, metadata, members, groups, components, compFlags] = await Promise.all([
        db.getLocations(org.id),
        db.getStockItems(org.id),
        db.getStockItemSites(org.id),
        db.getStockOrderHistory(org.id),
        db.getSupplierOrderConfirmations(org.id),
        db.getSupplierAssignments(org.id),
        db.getSupplierMetadata(org.id),
        db.getOrgMembersWithEmail(org.id),
        db.getSkuGroupsWithItems(org.id),
        db.getRecipeComponents(org.id),
        db.getComponentFlags(org.id),
      ]);
      setLocations(locs);
      setItems(stockItems);
      setSites(itemSites);
      setOrderHistory(history);
      setOrderConfirmations(confirmations);
      setSupplierAssignments(assignments);
      setSupplierMetadata(metadata);
      setOrgMembers(members);
      setSkuGroups(groups);
      setRecipeComponents(components);
      setComponentFlags(compFlags);
      setSelectedLocationId(prev => prev && locs.some(l => l.id === prev) ? prev : (locs.find(l => l.active)?.id || locs[0]?.id || null));
    } catch (err) {
      toast.error('Failed to load stock data: ' + (err.message || 'unknown error'));
      console.error(err);
    }
    setLoading(false);
  }

  // Suppliers assigned to whoever's logged in — the "My Suppliers" filter
  // narrows to these. Distinct suppliers across all sites, for the
  // assignment modal's list.
  const mySuppliers = useMemo(
    () => supplierAssignments.filter(a => a.user_id === user?.id).map(a => a.supplier),
    [supplierAssignments, user?.id]
  );
  const allSuppliers = useMemo(
    () => [...new Set(sites.map(s => s.supplier).filter(Boolean))].sort(),
    [sites]
  );

  const activeLocations = useMemo(() => locations.filter(l => l.active), [locations]);

  // Most recent ordered_date per (item, location) — orderHistory is
  // already sorted newest-first, so the first hit per key wins.
  const lastOrderedByKey = useMemo(() => {
    const map = {};
    for (const row of orderHistory) {
      const key = `${row.item_id}:${row.location_id}`;
      if (!(key in map)) map[key] = row.ordered_date;
    }
    return map;
  }, [orderHistory]);

  async function handleStatusUpdate(siteRowId, status) {
    setSites(prev => prev.map(s => s.id === siteRowId ? { ...s, current_status: status } : s));
    try {
      await db.updateSiteItemStatus(siteRowId, status);
    } catch (err) {
      toast.error('Failed to update status: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  async function handleClearFlag(siteRowId) {
    setSites(prev => prev.map(s => s.id === siteRowId ? { ...s, staff_flag_level: null, staff_flagged_at: null, staff_flagged_by_name: null } : s));
    try {
      await db.clearStockItemFlag(siteRowId);
    } catch (err) {
      toast.error('Failed to clear flag: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  async function handleClearComponentFlag(rowId) {
    setComponentFlags(prev => prev.filter(r => r.id !== rowId));
    try {
      await db.clearComponentFlag(rowId);
    } catch (err) {
      toast.error('Failed to clear flag: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  async function handleOrderQtyUpdate(siteRowId, orderQty) {
    setSites(prev => prev.map(s => s.id === siteRowId ? { ...s, order_qty: orderQty } : s));
    try {
      await db.updateSiteItemOrderQty(siteRowId, orderQty);
    } catch (err) {
      toast.error('Failed to update order qty: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  async function handleOrderedUpdate(siteRowId, ordered) {
    setSites(prev => prev.map(s => s.id === siteRowId ? { ...s, ordered, ordered_at: ordered ? new Date().toISOString() : null } : s));
    try {
      await db.updateSiteItemOrdered(siteRowId, ordered);
    } catch (err) {
      toast.error('Failed to update ordered status: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  async function handleDeferredUntilUpdate(siteRowId, deferredUntil) {
    setSites(prev => prev.map(s => s.id === siteRowId ? { ...s, deferred_until: deferredUntil } : s));
    try {
      await db.updateSiteItemDeferredUntil(siteRowId, deferredUntil);
    } catch (err) {
      toast.error('Failed to update defer status: ' + (err.message || 'unknown error'));
      console.error(err);
      loadData();
    }
  }

  // Active staff flags across SKUs and prepared components, for the tab badge
  const staffFlagCount = sites.filter(r => r.staff_flag_level).length + componentFlags.length;

  const TABS = [
    { id: 'items',     label: 'Items',     Icon: Package },
    { id: 'stocktake', label: 'Stocktake', Icon: ClipboardList },
    { id: 'staff-flags', label: 'Staff Flags', Icon: AlertTriangle },
    { id: 'stock-check', label: 'Stock Check', Icon: Flag },
    { id: 'packaging', label: 'Packaging', Icon: Box },
    { id: 'ordering',  label: 'Ordering',  Icon: ShoppingCart },
    { id: 'order-status', label: 'Order Status', Icon: Truck },
    { id: 'history',   label: 'History',   Icon: History },
    { id: 'insights',  label: 'Insights',  Icon: TrendingUp },
    { id: 'groups',    label: 'Groups',    Icon: Layers },
    { id: 'locations', label: 'Locations', Icon: MapPin },
  ];

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-gray-200" style={{ borderTopColor: 'var(--primary)' }} />
        <span className="text-xs text-gray-400">Loading R-Stock…</span>
      </div>
    );
  }

  return (
    <>
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl flex items-center justify-center shadow-soft" style={{ backgroundColor: 'var(--primary)' }}>
            <Package size={22} className="text-white" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-gray-900 tracking-tight">R-Stock</h2>
            <p className="text-xs text-gray-400 mt-0.5">Inventory &amp; ordering</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2 px-3 py-2 bg-white rounded-xl border border-gray-200 shadow-soft">
            <Package size={14} className="text-gray-400" />
            <span className="text-sm font-semibold text-gray-900">{items.length}</span>
            <span className="text-xs text-gray-500">item{items.length !== 1 ? 's' : ''}</span>
          </div>
          <div className="flex items-center gap-2 px-3 py-2 bg-white rounded-xl border border-gray-200 shadow-soft">
            <MapPin size={14} className="text-gray-400" />
            <span className="text-sm font-semibold text-gray-900">{activeLocations.length}</span>
            <span className="text-xs text-gray-500">location{activeLocations.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-xl w-fit flex-wrap">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            onClick={() => setActiveTab(id)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${activeTab === id ? 'tab-active' : 'tab-inactive'}`}
          >
            <Icon size={15} />
            {label}
            {id === 'staff-flags' && staffFlagCount > 0 && (
              <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-bold leading-none">{staffFlagCount}</span>
            )}
          </button>
        ))}
      </div>

      {activeTab === 'items' && (
        <ItemsTab
          items={items}
          sites={sites}
          locations={activeLocations}
          orgId={org.id}
          onRefresh={loadData}
        />
      )}
      {activeTab === 'stocktake' && (
        <StocktakeTab
          items={items}
          sites={sites}
          locations={activeLocations}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          onUpdateStatus={handleStatusUpdate}
          onUpdateOrderQty={handleOrderQtyUpdate}
          onClearFlag={handleClearFlag}
          lastOrderedByKey={lastOrderedByKey}
          mySuppliers={mySuppliers}
          onManageSuppliers={() => setShowAssignmentsModal(true)}
        />
      )}
      {activeTab === 'staff-flags' && (
        <StaffFlagsTab
          items={items}
          sites={sites}
          components={recipeComponents}
          componentSites={componentFlags}
          locations={activeLocations}
          onClearItemFlag={handleClearFlag}
          onClearComponentFlag={handleClearComponentFlag}
        />
      )}
      {activeTab === 'stock-check' && (
        <StockCheckTab
          items={items}
          sites={sites}
          locations={activeLocations}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          orgId={org.id}
          user={user}
          onRefresh={loadData}
        />
      )}
      {activeTab === 'packaging' && (
        <StocktakeTab
          items={items}
          sites={sites}
          locations={activeLocations}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          onUpdateStatus={handleStatusUpdate}
          onUpdateOrderQty={handleOrderQtyUpdate}
          onClearFlag={handleClearFlag}
          lastOrderedByKey={lastOrderedByKey}
          pinnedCategory="PCK"
          mySuppliers={mySuppliers}
          onManageSuppliers={() => setShowAssignmentsModal(true)}
        />
      )}
      {activeTab === 'ordering' && (
        <OrderingTab
          items={items}
          sites={sites}
          locations={activeLocations}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          onUpdateOrderQty={handleOrderQtyUpdate}
          onUpdateOrdered={handleOrderedUpdate}
          onUpdateDeferredUntil={handleDeferredUntilUpdate}
          mySuppliers={mySuppliers}
          onManageSuppliers={() => setShowAssignmentsModal(true)}
          supplierMetadata={supplierMetadata}
          onManageSupplierMetadata={() => setShowSupplierMetadataModal(true)}
        />
      )}
      {activeTab === 'order-status' && (
        <OrderStatusTab
          items={items}
          sites={sites}
          locations={activeLocations}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          orderConfirmations={orderConfirmations}
        />
      )}
      {activeTab === 'history' && (
        <HistoryTab
          items={items}
          locations={activeLocations}
          orderHistory={orderHistory}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
        />
      )}
      {activeTab === 'insights' && (
        <InsightsTab
          items={items}
          sites={sites}
          locations={activeLocations}
          orderHistory={orderHistory}
          selectedLocationId={selectedLocationId}
          onSelectLocation={setSelectedLocationId}
          lastOrderedByKey={lastOrderedByKey}
        />
      )}
      {activeTab === 'groups' && (
        <GroupsTab
          groups={skuGroups}
          items={items}
          components={recipeComponents}
          orgId={org.id}
          onRefresh={loadData}
        />
      )}
      {activeTab === 'locations' && (
        <LocationsTab
          locations={locations}
          orgId={org.id}
          onRefresh={loadData}
        />
      )}
    </div>
    {showAssignmentsModal && (
      <SupplierAssignmentsModal
        suppliers={allSuppliers}
        assignments={supplierAssignments}
        orgMembers={orgMembers}
        orgId={org.id}
        onClose={() => setShowAssignmentsModal(false)}
        onSaved={loadData}
      />
    )}
    {showSupplierMetadataModal && (
      <SupplierMetadataModal
        suppliers={allSuppliers}
        metadata={supplierMetadata}
        orgId={org.id}
        onClose={() => setShowSupplierMetadataModal(false)}
        onSaved={loadData}
      />
    )}
    </>
  );
}
