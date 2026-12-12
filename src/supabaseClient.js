import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.REACT_APP_SUPABASE_URL || 'YOUR_SUPABASE_URL';
const supabaseAnonKey = process.env.REACT_APP_SUPABASE_ANON_KEY || 'YOUR_SUPABASE_ANON_KEY';

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

// Database helper functions
export const db = {

  // ── Org / onboarding ─────────────────────────────────────────────────────────

  // Returns the org record for this user, or null if they have none yet.
  async getOrgForUser(userId) {
    const { data, error } = await supabase
      .from('org_members')
      .select('org_id, organisations(id, name, timezone, config, plan, plan_staff_limit, trial_ends_at, stripe_customer_id, stripe_subscription_id, public_token, production_public_token, transfer_public_token, staff_hub_public_token)')
      .eq('user_id', userId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    if (!data) return null;
    return data.organisations;
  },

  // Update fields on the org record (e.g. config jsonb).
  async updateOrg(orgId, updates) {
    const { data, error } = await supabase
      .from('organisations')
      .update(updates)
      .eq('id', orgId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Rotate the org's public roster-share token (invalidates any previously shared link).
  async regenerateOrgPublicToken(orgId) {
    const { data, error } = await supabase
      .from('organisations')
      .update({ public_token: crypto.randomUUID() })
      .eq('id', orgId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Rotate the org's public production-plan-share token (invalidates any previously shared link).
  async regenerateOrgProductionPublicToken(orgId) {
    const { data, error } = await supabase
      .from('organisations')
      .update({ production_public_token: crypto.randomUUID() })
      .eq('id', orgId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Rotate the org's public Transfer Hub-share token (invalidates any previously shared link).
  async regenerateOrgTransferPublicToken(orgId) {
    const { data, error } = await supabase
      .from('organisations')
      .update({ transfer_public_token: crypto.randomUUID() })
      .eq('id', orgId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Rotate the org's public Staff Hub-share token (invalidates any previously shared link).
  async regenerateOrgStaffHubPublicToken(orgId) {
    const { data, error } = await supabase
      .from('organisations')
      .update({ staff_hub_public_token: crypto.randomUUID() })
      .eq('id', orgId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Create a new org and make this user its owner. Returns the new org record.
  async createOrg(userId, orgName) {
    const { data, error } = await supabase.rpc('create_org_for_user', { org_name: orgName });
    if (error) throw error;
    return data;
  },

  // ── Staff ────────────────────────────────────────────────────────────────────

  async getStaff(orgId) {
    const { data, error } = await supabase
      .from('staff')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    return (data || []).map(staff => {
      // Normalize employment type to canonical values ('FT', 'PT', 'Casual')
      const rawType = (staff.employment_type || '').toLowerCase().replace(/[-_\s]/g, '');
      const employmentType = rawType.startsWith('full') ? 'FT'
        : rawType.startsWith('part') ? 'PT'
        : rawType === 'ft' ? 'FT'
        : rawType === 'pt' ? 'PT'
        : staff.employment_type || 'Casual';
      return {
        id: staff.id,
        name: staff.name,
        email: staff.email || '',
        publicToken: staff.public_token || null,
        pin: staff.pin || '',
        hourlyRate: staff.hourly_rate,
        weekendRate: staff.weekend_rate,
        employmentType,
        active: staff.active !== false,
        locationId: staff.location_id || null
      };
    });
  },

  async createStaff(orgId, userId, staffData) {
    const { data, error } = await supabase
      .from('staff')
      .insert([{ ...staffData, org_id: orgId, user_id: userId }])
      .select()
      .single();

    if (error) throw error;
    return data;
  },

  async updateStaff(staffId, staffData) {
    const { data, error } = await supabase
      .from('staff')
      .update(staffData)
      .eq('id', staffId)
      .select()
      .single();

    if (error) throw error;
    return data;
  },

  async deleteStaff(staffId) {
    const { error } = await supabase
      .from('staff')
      .update({ active: false })
      .eq('id', staffId);

    if (error) throw error;
  },

  async restoreStaff(staffId) {
    const { error } = await supabase
      .from('staff')
      .update({ active: true })
      .eq('id', staffId);

    if (error) throw error;
  },

  // ── Schedules ────────────────────────────────────────────────────────────────

  async getSchedules(orgId, startDate, endDate) {
    console.log(`📥 Loading schedules ${startDate} → ${endDate}...`);

    let allData = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
      let query = supabase
        .from('schedules')
        .select('*')
        .eq('org_id', orgId)
        .order('date_key', { ascending: true })
        .order('staff_id', { ascending: true })
        .order('time_slot', { ascending: true })
        .range(page * pageSize, (page + 1) * pageSize - 1);

      if (startDate) query = query.gte('date_key', startDate);
      if (endDate)   query = query.lte('date_key', endDate);

      const { data, error } = await query;

      if (error) throw error;

      if (data && data.length > 0) {
        allData = allData.concat(data);
        hasMore = data.length === pageSize;
        page++;
      } else {
        hasMore = false;
      }
    }

    console.log(`✅ Loaded ${allData.length} schedule slots`);

    const scheduleObj = {};
    allData.forEach(item => {
      const key = `${item.date_key}|${item.staff_id}|${item.time_slot}`;
      scheduleObj[key] = {
        roleId: item.role_id,
        roleCode: item.role_code,
        roleColor: item.role_color,
        locationId: item.location_id || null
      };
    });

    return scheduleObj;
  },

  async saveSchedules(orgId, userId, scheduleObj) {
    const scheduleArray = Object.entries(scheduleObj).map(([key, value]) => {
      const [dateKey, staffId, timeSlot] = key.split('|');
      return {
        org_id: orgId,
        user_id: userId,
        date_key: dateKey,
        staff_id: staffId,
        time_slot: timeSlot,
        role_id: value.roleId,
        role_code: value.roleCode,
        role_color: value.roleColor,
        location_id: value.locationId || null
      };
    });

    if (scheduleArray.length === 0) {
      console.warn('⚠️ Attempted to save empty schedule - skipping');
      return;
    }

    // Derive date window from the keys being saved (avoid reading entire table)
    const dateKeys = [...new Set(scheduleArray.map(s => s.date_key))].sort();
    const windowStart = dateKeys[0];
    const windowEnd = dateKeys[dateKeys.length - 1];

    console.log(`💾 Saving ${scheduleArray.length} slots (${windowStart} → ${windowEnd})...`);

    let existing = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
      const { data } = await supabase
        .from('schedules')
        .select('date_key, staff_id, time_slot')
        .eq('org_id', orgId)
        .gte('date_key', windowStart)
        .lte('date_key', windowEnd)
        .order('date_key', { ascending: true })
        .range(page * pageSize, (page + 1) * pageSize - 1);

      if (data && data.length > 0) {
        existing = existing.concat(data);
        hasMore = data.length === pageSize;
        page++;
      } else {
        hasMore = false;
      }
    }

    console.log(`📋 Found ${existing.length} existing slots`);

    const newKeys = new Set(
      scheduleArray.map(s => `${s.date_key}|${s.staff_id}|${s.time_slot}`)
    );

    const toDelete = existing.filter(row => {
      const key = `${row.date_key}|${row.staff_id}|${row.time_slot}`;
      return !newKeys.has(key);
    });

    // Upsert the new/changed slots BEFORE deleting stale ones. If a batch
    // fails partway through, the old rows are still there instead of
    // already-deleted -- a failed save loses nothing instead of leaving a
    // silent gap in the roster.
    const batchSize = 500;
    let totalUpserted = 0;

    for (let i = 0; i < scheduleArray.length; i += batchSize) {
      const batch = scheduleArray.slice(i, i + batchSize);

      const { error: upsertError } = await supabase
        .from('schedules')
        .upsert(batch, {
          onConflict: 'org_id,date_key,staff_id,time_slot'
        });

      if (upsertError) {
        console.error(`❌ Batch ${Math.floor(i / batchSize) + 1} error:`, upsertError);
        throw upsertError;
      }

      totalUpserted += batch.length;
      console.log(`✅ Batch ${Math.floor(i / batchSize) + 1}: ${batch.length} slots (${totalUpserted}/${scheduleArray.length})`);
    }

    if (toDelete.length > 0) {
      const deleteBatchSize = 100;
      for (let i = 0; i < toDelete.length; i += deleteBatchSize) {
        const batch = toDelete.slice(i, i + deleteBatchSize);
        const conditions = batch.map(row =>
          `and(date_key.eq.${row.date_key},staff_id.eq.${row.staff_id},time_slot.eq.${row.time_slot})`
        );

        const { error } = await supabase
          .from('schedules')
          .delete()
          .eq('org_id', orgId)
          .or(conditions.join(','));

        if (error) {
          console.error('❌ Batch delete error:', error);
          throw error;
        }
      }
      console.log(`🗑️ Deleted ${toDelete.length} removed slots`);
    }

    console.log(`✅ Successfully saved all ${scheduleArray.length} slots`);
  },

  async saveSchedulesDelta(orgId, userId, newSchedule, previousSchedule) {
    const toUpsert = [];
    const toDeleteKeys = [];

    for (const [key, value] of Object.entries(newSchedule)) {
      const prev = previousSchedule[key];
      if (!prev || prev.roleId !== value.roleId || prev.roleCode !== value.roleCode || prev.roleColor !== value.roleColor || (prev.locationId || null) !== (value.locationId || null)) {
        const [dateKey, staffId, timeSlot] = key.split('|');
        toUpsert.push({
          org_id: orgId,
          user_id: userId,
          date_key: dateKey,
          staff_id: staffId,
          time_slot: timeSlot,
          role_id: value.roleId,
          role_code: value.roleCode,
          role_color: value.roleColor,
          location_id: value.locationId || null
        });
      }
    }

    for (const key of Object.keys(previousSchedule)) {
      if (!newSchedule[key]) {
        toDeleteKeys.push(key);
      }
    }

    if (toUpsert.length === 0 && toDeleteKeys.length === 0) {
      console.log('💤 No changes to save');
      return;
    }

    console.log(`💾 Delta save: ${toUpsert.length} upserts, ${toDeleteKeys.length} deletes`);

    // Upsert before delete (see saveSchedules above) so a failed batch
    // can't leave a gap where a slot was removed but its replacement
    // never landed.
    if (toUpsert.length > 0) {
      const batchSize = 500;
      for (let i = 0; i < toUpsert.length; i += batchSize) {
        const batch = toUpsert.slice(i, i + batchSize);
        const { error } = await supabase
          .from('schedules')
          .upsert(batch, { onConflict: 'org_id,date_key,staff_id,time_slot' });

        if (error) {
          console.error('❌ Batch upsert error:', error);
          throw error;
        }
      }
      console.log(`✅ Upserted ${toUpsert.length} slots`);
    }

    if (toDeleteKeys.length > 0) {
      const batchSize = 100;
      for (let i = 0; i < toDeleteKeys.length; i += batchSize) {
        const batch = toDeleteKeys.slice(i, i + batchSize);
        const conditions = batch.map(key => {
          const [dateKey, staffId, timeSlot] = key.split('|');
          return `and(date_key.eq.${dateKey},staff_id.eq.${staffId},time_slot.eq.${timeSlot})`;
        });

        const { error } = await supabase
          .from('schedules')
          .delete()
          .eq('org_id', orgId)
          .or(conditions.join(','));

        if (error) {
          console.error('❌ Batch delete error:', error);
          throw error;
        }
      }
      console.log(`🗑️ Deleted ${toDeleteKeys.length} removed slots`);
    }
  },

  // ── Settings ─────────────────────────────────────────────────────────────────

  async getSettings(orgId) {
    const { data, error } = await supabase
      .from('business_settings')
      .select('*')
      .eq('org_id', orgId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    return data;
  },

  async saveSettings(orgId, userId, settings) {
    const existing = await this.getSettings(orgId);

    if (existing) {
      const { data, error } = await supabase
        .from('business_settings')
        .update({ ...settings, updated_at: new Date().toISOString() })
        .eq('org_id', orgId)
        .select()
        .single();

      if (error) throw error;
      return data;
    } else {
      const { data, error } = await supabase
        .from('business_settings')
        .insert([{ ...settings, org_id: orgId, user_id: userId }])
        .select()
        .single();

      if (error) throw error;
      return data;
    }
  },

  // ── Staff order ───────────────────────────────────────────────────────────────

  async getStaffOrder(orgId) {
    const { data, error } = await supabase
      .from('staff_order')
      .select('*')
      .eq('org_id', orgId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    return data?.staff_ids || [];
  },

  async saveStaffOrder(orgId, userId, staffIds) {
    const existing = await supabase
      .from('staff_order')
      .select('id')
      .eq('org_id', orgId)
      .single();

    if (existing.data) {
      const { error } = await supabase
        .from('staff_order')
        .update({ staff_ids: staffIds, updated_at: new Date().toISOString() })
        .eq('org_id', orgId);

      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('staff_order')
        .insert([{ org_id: orgId, user_id: userId, staff_ids: staffIds }]);

      if (error) throw error;
    }
  },

  // ── Shift templates ───────────────────────────────────────────────────────────

  async getTemplates(orgId) {
    const { data, error } = await supabase
      .from('shift_templates')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    return (data || []).map(template => ({
      id: template.id,
      name: template.name,
      roleId: template.role_id,
      roleCode: template.role_code,
      roleColor: template.role_color,
      startTime: template.start_time,
      endTime: template.end_time
    }));
  },

  async saveTemplate(orgId, userId, template) {
    const { data, error } = await supabase
      .from('shift_templates')
      .insert([{
        id: template.id,
        org_id: orgId,
        user_id: userId,
        name: template.name,
        role_id: template.roleId,
        role_code: template.roleCode,
        role_color: template.roleColor,
        start_time: template.startTime,
        end_time: template.endTime
      }])
      .select()
      .single();

    if (error) throw error;
    return data;
  },

  async deleteTemplate(templateId) {
    const { error } = await supabase
      .from('shift_templates')
      .delete()
      .eq('id', templateId);

    if (error) throw error;
  },

  // ── Revenue ───────────────────────────────────────────────────────────────────

  async getRevenue(orgId, startDate, endDate) {
    const { data, error } = await supabase
      .from('daily_revenue')
      .select('*')
      .eq('org_id', orgId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true });

    if (error) throw error;

    const revenueByDate = {};
    (data || []).forEach(row => {
      revenueByDate[row.date] = {
        projectedRevenue: row.projected_revenue || 0,
        otherRevenue: row.other_revenue || 0,
        notes: row.notes || ''
      };
    });

    return revenueByDate;
  },

  async saveRevenue(orgId, userId, date, revenueData) {
    const { data: existing } = await supabase
      .from('daily_revenue')
      .select('id')
      .eq('org_id', orgId)
      .eq('date', date)
      .single();

    if (existing) {
      const { error } = await supabase
        .from('daily_revenue')
        .update({
          projected_revenue: revenueData.projectedRevenue,
          other_revenue: revenueData.otherRevenue,
          notes: revenueData.notes,
          updated_at: new Date().toISOString()
        })
        .eq('org_id', orgId)
        .eq('date', date);

      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('daily_revenue')
        .insert([{
          org_id: orgId,
          user_id: userId,
          date: date,
          projected_revenue: revenueData.projectedRevenue,
          other_revenue: revenueData.otherRevenue,
          notes: revenueData.notes
        }]);

      if (error) throw error;
    }
  },

  async deleteRevenue(orgId, date) {
    const { error } = await supabase
      .from('daily_revenue')
      .delete()
      .eq('org_id', orgId)
      .eq('date', date);

    if (error) throw error;
  },

  // Real per-day revenue from POS/delivery sales (sales_history, the same
  // source R-Topline reads), summed across every channel -- lets the
  // Analytics Revenue tab auto-fill actual figures instead of requiring the
  // manual daily_revenue entry it used before sales_history existed.
  // Paginated for the same reason getItemSalesByRange is: a multi-week range
  // can exceed PostgREST's 1000-row default cap.
  async getActualDailyRevenue(orgId, startDate, endDate) {
    const PAGE = 1000;
    let from = 0;
    const totals = {};
    for (;;) {
      const { data, error } = await supabase
        .from('sales_history')
        .select('sale_date, revenue')
        .eq('org_id', orgId)
        .gte('sale_date', startDate)
        .lte('sale_date', endDate)
        .range(from, from + PAGE - 1);
      if (error) throw error;
      (data || []).forEach(row => {
        totals[row.sale_date] = (totals[row.sale_date] || 0) + (row.revenue || 0);
      });
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    return totals;
  },

  // ── User profile ──────────────────────────────────────────────────────────────

  async getUserProfile(userId) {
    const { data, error } = await supabase
      .from('user_profiles')
      .select('*')
      .eq('user_id', userId)
      .single();

    if (error && error.code !== 'PGRST116') throw error;
    return data;
  },

  // ── Availability ──────────────────────────────────────────────────────────────

  async getAvailability(staffId, startDate, endDate) {
    const { data, error } = await supabase
      .from('staff_availability')
      .select('*')
      .eq('staff_id', staffId)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date', { ascending: true });

    if (error) throw error;
    return data || [];
  },

  // Every "can't work" / "limited hours" entry for the org from `fromDate` on,
  // across all staff and weeks -- the Time off list. Past entries are only
  // fetched when asked for (fromDate in the past).
  async getTimeOff(orgId, fromDate) {
    const { data, error } = await supabase
      .from('staff_availability')
      .select('*')
      .eq('org_id', orgId)
      .in('status', ['unavailable', 'partial'])
      .gte('date', fromDate)
      .order('date', { ascending: true });

    if (error) throw error;
    return data || [];
  },

  async setAvailability(orgId, staffId, date, status, startTime = null, endTime = null, notes = null) {
    if (!status) {
      // Clear: delete the row rather than upserting null (status is NOT NULL in DB)
      const { error } = await supabase
        .from('staff_availability')
        .delete()
        .eq('staff_id', staffId)
        .eq('date', date);
      if (error) throw error;
      return;
    }
    const { error } = await supabase
      .from('staff_availability')
      .upsert({
        org_id: orgId,
        staff_id: staffId,
        date: date,
        status: status,
        start_time: startTime,
        end_time: endTime,
        notes: notes
      }, {
        onConflict: 'staff_id,date'
      });
    if (error) throw error;
  },

  // ── Packaging Items ───────────────────────────────────────────────────────────

  async getPackagingItems(userId) {
    const { data, error } = await supabase
      .from('packaging_items')
      .select('*')
      .eq('user_id', userId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (error) throw error;
    return (data || []).map(row => ({
      id: row.id,
      name: row.name,
      sku_code: row.sku_code || '',
      unit: row.unit || 'units',
      reorder_level: row.reorder_level || 0,
      reorder_qty: row.reorder_qty || 0,
      notes: row.notes || '',
      color: row.color || '#6366f1',
      sort_order: row.sort_order || 0,
    }));
  },

  async createPackagingItem(userId, item) {
    const { data, error } = await supabase
      .from('packaging_items')
      .insert([{ ...item, user_id: userId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updatePackagingItem(itemId, item) {
    const { data, error } = await supabase
      .from('packaging_items')
      .update({ ...item, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deletePackagingItem(itemId) {
    const { error } = await supabase
      .from('packaging_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  // ── Packaging Inventory ───────────────────────────────────────────────────────

  async getInventoryEvents(userId) {
    const { data, error } = await supabase
      .from('packaging_inventory')
      .select('*')
      .eq('user_id', userId)
      .order('date', { ascending: false })
      .order('created_at', { ascending: false });

    if (error) throw error;
    return (data || []).map(row => ({
      id: row.id,
      packaging_item_id: row.packaging_item_id,
      type: row.type,
      date: row.date,
      quantity: row.quantity,
      notes: row.notes || '',
      supplier: row.supplier || '',
      created_at: row.created_at,
    }));
  },

  async addInventoryEvent(userId, event) {
    const { data, error } = await supabase
      .from('packaging_inventory')
      .insert([{ ...event, user_id: userId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteInventoryEvent(eventId) {
    const { error } = await supabase
      .from('packaging_inventory')
      .delete()
      .eq('id', eventId);
    if (error) throw error;
  },

  // ── Published weeks ───────────────────────────────────────────────────────────

  async getPublishedWeeks(orgId) {
    const { data, error } = await supabase
      .from('published_weeks')
      .select('week_start')
      .eq('org_id', orgId);
    if (error) throw error;
    return (data || []).map(r => r.week_start); // array of 'YYYY-MM-DD' strings
  },

  async publishWeek(orgId, userId, weekStart) {
    const { error } = await supabase
      .from('published_weeks')
      .upsert({ org_id: orgId, week_start: weekStart, published_by: userId, published_at: new Date().toISOString() }, { onConflict: 'org_id,week_start' });
    if (error) throw error;
  },

  // ── Shift swap requests ───────────────────────────────────────────────────────

  async getSwapRequests(orgId, startDate, endDate) {
    const { data, error } = await supabase
      .from('shift_swap_requests')
      .select('date_key, staff_id, time_slot, status')
      .eq('org_id', orgId)
      .eq('status', 'open')
      .gte('date_key', startDate)
      .lte('date_key', endDate);
    if (error) throw error;
    return data || [];
  },

  async createSwapRequest(orgId, dateKey, staffId, timeSlot) {
    const { error } = await supabase
      .from('shift_swap_requests')
      .upsert({ org_id: orgId, date_key: dateKey, staff_id: staffId, time_slot: timeSlot, status: 'open' },
        { onConflict: 'org_id,date_key,staff_id,time_slot', ignoreDuplicates: false });
    if (error) throw error;
  },

  async resolveSwapRequest(orgId, dateKey, staffId) {
    const { error } = await supabase
      .from('shift_swap_requests')
      .update({ status: 'filled' })
      .eq('org_id', orgId)
      .eq('date_key', dateKey)
      .eq('staff_id', staffId)
      .eq('status', 'open');
    if (error) throw error;
  },

  async cancelSwapRequest(orgId, dateKey, staffId) {
    const { error } = await supabase
      .from('shift_swap_requests')
      .delete()
      .eq('org_id', orgId)
      .eq('date_key', dateKey)
      .eq('staff_id', staffId);
    if (error) throw error;
  },

  async unpublishWeek(orgId, weekStart) {
    const { error } = await supabase
      .from('published_weeks')
      .delete()
      .eq('org_id', orgId)
      .eq('week_start', weekStart);
    if (error) throw error;
  },

  // ── Ordering: Distributors ────────────────────────────────────────────────────

  async getOrderingDistributors(userId) {
    const { data, error } = await supabase
      .from('ordering_distributors')
      .select('*')
      .eq('user_id', userId)
      .order('name', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createOrderingDistributor(userId, name) {
    const { data, error } = await supabase
      .from('ordering_distributors')
      .insert([{ user_id: userId, name }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteOrderingDistributor(distributorId) {
    const { error } = await supabase
      .from('ordering_distributors')
      .delete()
      .eq('id', distributorId);
    if (error) throw error;
  },

  // ── Ordering: Items ───────────────────────────────────────────────────────────

  async getOrderingItems(userId) {
    const { data, error } = await supabase
      .from('ordering_items')
      .select('*')
      .eq('user_id', userId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return (data || []).map(row => ({
      id:                row.id,
      sku:               row.sku,
      default_qty:       row.default_qty,
      uom:               row.uom,
      distributor_id:    row.distributor_id,
      sort_order:        row.sort_order,
      current_status:    row.current_status || 'in_stock',
      current_qty:       row.current_qty,
      status_updated_at: row.status_updated_at,
      created_at:        row.created_at,
    }));
  },

  async createOrderingItem(userId, item) {
    const { data, error } = await supabase
      .from('ordering_items')
      .insert([{ ...item, user_id: userId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async bulkCreateOrderingItems(userId, items) {
    const rows = items.map(item => ({ ...item, user_id: userId }));
    const { error } = await supabase
      .from('ordering_items')
      .insert(rows);
    if (error) throw error;
  },

  async updateOrderingItem(itemId, updates) {
    const { data, error } = await supabase
      .from('ordering_items')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateOrderingItemStatus(itemId, status) {
    const { error } = await supabase
      .from('ordering_items')
      .update({ current_status: status, status_updated_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', itemId);
    if (error) throw error;
  },

  async updateOrderingItemQty(itemId, qty) {
    const { error } = await supabase
      .from('ordering_items')
      .update({ current_qty: qty, updated_at: new Date().toISOString() })
      .eq('id', itemId);
    if (error) throw error;
  },

  async deleteOrderingItem(itemId) {
    const { error } = await supabase
      .from('ordering_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  // ── Ordering: Order History ───────────────────────────────────────────────────

  async getOrderHistory(userId) {
    const { data, error } = await supabase
      .from('order_history')
      .select('*')
      .eq('user_id', userId)
      .order('placed_at', { ascending: false });
    if (error) throw error;
    return data || [];
  },

  async createOrderHistoryRecord(userId, record) {
    const { data, error } = await supabase
      .from('order_history')
      .insert([{ ...record, user_id: userId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // ── Stock: Locations ────────────────────────────────────────────────────────

  async getLocations(orgId) {
    const { data, error } = await supabase
      .from('locations')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createLocation(orgId, name) {
    const { data, error } = await supabase
      .from('locations')
      .insert([{ org_id: orgId, name }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateLocation(locationId, updates) {
    const { data, error } = await supabase
      .from('locations')
      .update(updates)
      .eq('id', locationId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteLocation(locationId) {
    const { error } = await supabase
      .from('locations')
      .delete()
      .eq('id', locationId);
    if (error) throw error;
  },

  // ── Stock: Items (shared catalog) ───────────────────────────────────────────
  // One item per SKU per org — never duplicated per site. Which site(s)
  // carry it live in stock_item_sites below.

  async getStockItems(orgId) {
    const { data, error } = await supabase
      .from('stock_items')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  // Sequential per-org SKU, e.g. "SKU-0007". Not collision-proof under
  // concurrent writers, but this is a low-concurrency admin workflow.
  async _nextSku(orgId) {
    const { data, error } = await supabase
      .from('stock_items')
      .select('sku')
      .eq('org_id', orgId)
      .not('sku', 'is', null);
    if (error) throw error;
    const maxNum = (data || []).reduce((max, row) => {
      const n = parseInt((row.sku || '').replace(/^SKU-/, ''), 10);
      return isNaN(n) ? max : Math.max(max, n);
    }, 0);
    return `SKU-${String(maxNum + 1).padStart(4, '0')}`;
  },

  async createStockItem(orgId, item) {
    const sku = await this._nextSku(orgId);
    const { data, error } = await supabase
      .from('stock_items')
      .insert([{ ...item, org_id: orgId, sku }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateStockItem(itemId, item) {
    const { data, error } = await supabase
      .from('stock_items')
      .update({ ...item, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteStockItem(itemId) {
    const { error } = await supabase
      .from('stock_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  // ── Stock: Site assignment ──────────────────────────────────────────────────
  // stock_item_sites says which location(s) carry a given item, and holds
  // that site's own supplier/reference qty — the same SKU can have a
  // different supplier at each site.

  async getStockItemSites(orgId) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .select('*')
      .eq('org_id', orgId);
    if (error) throw error;
    return data || [];
  },

  // Upserts so re-assigning an already-assigned item just updates its
  // supplier/qty rather than erroring. fulfilmentRoute/transferSourceLocationId/
  // reorderTriggerLevel are the Bourke St replenishment-routing fields --
  // the caller (ItemsTab) always prefills these from the existing row when
  // editing, so a save never silently resets a configured route back to
  // the 'supplier' default.
  async assignItemToSite(orgId, itemId, locationId, { supplier, supplierCode, referenceOrderQty, fulfilmentRoute, transferSourceLocationId, reorderTriggerLevel } = {}) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .upsert([{
        org_id: orgId,
        item_id: itemId,
        location_id: locationId,
        supplier: supplier || null,
        supplier_code: supplierCode || null,
        reference_order_qty: referenceOrderQty || 0,
        fulfilment_route: fulfilmentRoute || 'supplier',
        transfer_source_location_id: fulfilmentRoute === 'transfer' ? (transferSourceLocationId || null) : null,
        reorder_trigger_level: reorderTriggerLevel || 'low',
        updated_at: new Date().toISOString(),
      }], { onConflict: 'item_id,location_id' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async unassignItemFromSite(itemId, locationId) {
    const { error } = await supabase
      .from('stock_item_sites')
      .delete()
      .eq('item_id', itemId)
      .eq('location_id', locationId);
    if (error) throw error;
  },

  async updateSiteItemStatus(siteRowId, status) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .update({ current_status: status, updated_at: new Date().toISOString() })
      .eq('id', siteRowId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Dismisses a staff-raised flag (either tier) once an admin has reviewed
  // it -- doesn't touch current_status, that's a separate, deliberate call.
  async clearStockItemFlag(siteRowId) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .update({ staff_flag_level: null, staff_flagged_at: null, staff_flagged_by_name: null, updated_at: new Date().toISOString() })
      .eq('id', siteRowId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Staff flags on prepared components (the sauces/dressings etc. staff can flag
  // from the Stock Check alongside SKUs). Same staff_flag_* columns as
  // stock_item_sites, kept per component per site -- see public-stock-check.
  // Only flagged rows are fetched; unflagged ones carry nothing to show.
  async getComponentFlags(orgId) {
    const { data, error } = await supabase
      .from('component_sites')
      .select('*')
      .eq('org_id', orgId)
      .not('staff_flag_level', 'is', null);
    if (error) throw error;
    return data || [];
  },

  async clearComponentFlag(rowId) {
    const { error } = await supabase
      .from('component_sites')
      .update({ staff_flag_level: null, staff_flagged_at: null, staff_flagged_by_name: null, updated_at: new Date().toISOString() })
      .eq('id', rowId);
    if (error) throw error;
  },

  async updateSiteItemOrderQty(siteRowId, orderQty) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .update({ order_qty: orderQty, updated_at: new Date().toISOString() })
      .eq('id', siteRowId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateSiteItemOrdered(siteRowId, ordered) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .update({
        ordered,
        ordered_at: ordered ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', siteRowId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Deferring an item excludes it from "needs ordering" on the Order Status
  // tab (and the 8pm order-status email) until the date passes, without
  // touching current_status -- it still shows normally in Stocktake/Ordering,
  // since the stock is genuinely low, it's just not this cycle's order.
  async updateSiteItemDeferredUntil(siteRowId, deferredUntil) {
    const { data, error } = await supabase
      .from('stock_item_sites')
      .update({ deferred_until: deferredUntil, updated_at: new Date().toISOString() })
      .eq('id', siteRowId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // ── Stock: SKU Groups ────────────────────────────────────────────────────────
  // Admin-curated, named checklists for the mobile Stock Check page (e.g.
  // "Bus Stop", "FOH") -- independent of stock_items.category, which is a
  // broad supplier/accounting code, not a role-based checklist.

  async getSkuGroupsWithItems(orgId) {
    const { data, error } = await supabase
      .from('sku_groups')
      .select('*, sku_group_items(id, item_id, component_id, sort_order)')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return (data || []).map(g => ({
      ...g,
      items: (g.sku_group_items || []).sort((a, b) => a.sort_order - b.sort_order),
      sku_group_items: undefined,
    }));
  },

  async createSkuGroup(orgId, name) {
    const { data, error } = await supabase
      .from('sku_groups')
      .insert([{ org_id: orgId, name }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateSkuGroup(groupId, updates) {
    const { data, error } = await supabase
      .from('sku_groups')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', groupId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteSkuGroup(groupId) {
    const { error } = await supabase.from('sku_groups').delete().eq('id', groupId);
    if (error) throw error;
  },

  // Full replace -- simpler than tracking individual add/remove/reorder
  // calls from an admin UI that just manages one ordered list at a time.
  // orderedRefs is [{ kind: 'item' | 'component', id }], mirroring how a
  // group can mix stock SKUs with prepared recipe_components.
  async setSkuGroupItems(groupId, orderedRefs) {
    const { error: deleteError } = await supabase.from('sku_group_items').delete().eq('group_id', groupId);
    if (deleteError) throw deleteError;
    if (orderedRefs.length === 0) return [];
    const rows = orderedRefs.map((ref, i) => ({
      group_id: groupId,
      item_id: ref.kind === 'component' ? null : ref.id,
      component_id: ref.kind === 'component' ? ref.id : null,
      sort_order: i,
    }));
    const { data, error } = await supabase.from('sku_group_items').insert(rows).select();
    if (error) throw error;
    return data || [];
  },

  // ── Stock: Order history ────────────────────────────────────────────────────
  // Rows are written only by the nightly archive_and_reset_stock_orders()
  // Postgres function — the app only ever reads this.

  async getStockOrderHistory(orgId) {
    const { data, error } = await supabase
      .from('stock_order_history')
      .select('*')
      .eq('org_id', orgId)
      .order('ordered_date', { ascending: false })
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  },

  // Bulk import for one site's CSV: matches existing items by name
  // (case-insensitive) within the org so the same ingredient uploaded for
  // two sites becomes two site-assignments on one catalog item, not two
  // separate SKUs. New names are created in one batch insert and every
  // site-assignment is upserted in one batch — not one round trip per row,
  // which is what made large uploads (100+ rows) look like they'd hung.
  async bulkImportStockItems(orgId, locationId, rows) {
    // De-dupe rows sharing a name within the file itself (keep the last),
    // otherwise the same item_id+location_id could appear twice in the
    // batch upsert below, which Postgres rejects.
    const byName = new Map();
    for (const row of rows) byName.set(row.name.trim().toLowerCase(), row);
    const uniqueRows = [...byName.values()];

    const existing = await this.getStockItems(orgId);
    const existingByName = new Map(existing.map(i => [i.name.trim().toLowerCase(), i]));

    const newRows = uniqueRows.filter(r => !existingByName.has(r.name.trim().toLowerCase()));
    let createdItems = [];
    if (newRows.length > 0) {
      const startNum = parseInt((await this._nextSku(orgId)).replace('SKU-', ''), 10);
      const inserts = newRows.map((row, i) => ({
        org_id: orgId,
        name: row.name.trim(),
        category: row.category || null,
        uom: row.uom || 'units',
        sku: `SKU-${String(startNum + i).padStart(4, '0')}`,
        description: row.description || null,
        units_per_carton: row.units_per_carton || row.unitsPerCarton || null,
      }));
      const { data, error } = await supabase.from('stock_items').insert(inserts).select();
      if (error) throw error;
      createdItems = data || [];
    }

    const itemByName = new Map([
      ...existing.map(i => [i.name.trim().toLowerCase(), i]),
      ...createdItems.map(i => [i.name.trim().toLowerCase(), i]),
    ]);

    const assignmentRows = uniqueRows.map(row => ({
      org_id: orgId,
      item_id: itemByName.get(row.name.trim().toLowerCase()).id,
      location_id: locationId,
      supplier: row.supplier || null,
      supplier_code: row.supplierCode || row.supplier_code || null,
      reference_order_qty: row.reference_order_qty || 0,
      updated_at: new Date().toISOString(),
    }));

    const { data: assignments, error: assignError } = await supabase
      .from('stock_item_sites')
      .upsert(assignmentRows, { onConflict: 'item_id,location_id' })
      .select();
    if (assignError) throw assignError;

    return assignments || [];
  },

  // ── Stock: Supplier assignments ─────────────────────────────────────────────
  // Which org member orders each supplier -- powers the "My Suppliers"
  // filter. A convenience view, not access control: everyone can still see
  // everything, RLS is the same is_org_member policy as every other table.

  async getOrgMembersWithEmail(orgId) {
    const { data, error } = await supabase.rpc('get_org_members_with_email', { target_org_id: orgId });
    if (error) throw error;
    return data || [];
  },

  async getSupplierAssignments(orgId) {
    const { data, error } = await supabase
      .from('supplier_assignments')
      .select('*')
      .eq('org_id', orgId);
    if (error) throw error;
    return data || [];
  },

  async setSupplierAssignment(orgId, supplier, userId) {
    const { data, error } = await supabase
      .from('supplier_assignments')
      .upsert([{ org_id: orgId, supplier, user_id: userId, updated_at: new Date().toISOString() }], { onConflict: 'org_id,supplier' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async removeSupplierAssignment(orgId, supplier) {
    const { error } = await supabase
      .from('supplier_assignments')
      .delete()
      .eq('org_id', orgId)
      .eq('supplier', supplier);
    if (error) throw error;
  },

  async getSupplierMetadata(orgId) {
    const { data, error } = await supabase
      .from('supplier_metadata')
      .select('*')
      .eq('org_id', orgId);
    if (error) throw error;
    return data || [];
  },

  async setSupplierMetadata(orgId, supplier, updates) {
    const { data, error } = await supabase
      .from('supplier_metadata')
      .upsert([{ org_id: orgId, supplier, ...updates, updated_at: new Date().toISOString() }], { onConflict: 'org_id,supplier' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Written only by the check-order-confirmations Edge Function (service
  // role) -- read-only from here. See supabase_stock_order_confirmations_migration.sql.
  async getSupplierOrderConfirmations(orgId) {
    const { data, error } = await supabase
      .from('supplier_order_confirmations')
      .select('*')
      .eq('org_id', orgId);
    if (error) throw error;
    return data || [];
  },

  // ── Stock: end-of-day stock check & replenishment routing ──────────────────
  // See supabase_stock_bourke_replenishment.sql. One client-side call does
  // the whole submit: write the check + its lines, write current_level/
  // current_status back onto stock_item_sites, and for every flagged
  // transfer-route item create a Transfer Hub request -- orchestration
  // lives here rather than in a trigger, same convention as the rest of
  // this file (e.g. createStockItem provisioning site rows).

  async getLatestStockCheck(orgId, locationId) {
    const { data, error } = await supabase
      .from('stock_checks')
      .select('id, performed_at, performed_by_name')
      .eq('org_id', orgId)
      .eq('location_id', locationId)
      .order('performed_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  // rank: full=4 > half=3 > low=2 > critical=1 -- flags when level's rank
  // is at or below the item's configured trigger rank.
  async submitStockCheck(orgId, locationId, lines, { performedBy, performedByName, sourceLocationNameById } = {}) {
    const RANK = { full: 4, half: 3, low: 2, critical: 1 };

    const { data: check, error: checkError } = await supabase
      .from('stock_checks')
      .insert([{
        org_id: orgId,
        location_id: locationId,
        performed_by: performedBy || null,
        performed_by_name: performedByName || null,
        status: 'submitted',
      }])
      .select()
      .single();
    if (checkError) throw checkError;

    const flaggedLines = [];
    const checkLines = lines.map(({ site, level }) => {
      const flagged = RANK[level] <= RANK[site.reorder_trigger_level || 'low'];
      if (flagged) flaggedLines.push({ site, level });
      return { org_id: orgId, stock_check_id: check.id, site_id: site.id, level, flagged };
    });

    const { error: linesError } = await supabase.from('stock_check_lines').insert(checkLines);
    if (linesError) throw linesError;

    const nowIso = new Date().toISOString();
    await Promise.all(lines.map(({ site, level }) => {
      const flagged = RANK[level] <= RANK[site.reorder_trigger_level || 'low'];
      const newStatus = !flagged ? 'in_stock' : (level === 'critical' ? 'no_stock' : 'low_stock');
      return supabase
        .from('stock_item_sites')
        .update({ current_level: level, current_level_at: nowIso, current_status: newStatus, updated_at: nowIso })
        .eq('id', site.id);
    }));

    const transferLines = flaggedLines.filter(({ site }) => site.fulfilment_route === 'transfer');
    await Promise.all(transferLines.map(({ site, level }) => {
      const sourceName = sourceLocationNameById?.[site.transfer_source_location_id] || 'usual source';
      return supabase.from('transfer_requests').insert([{
        org_id: orgId,
        stock_item_id: site.item_id,
        requesting_location_id: locationId,
        quantity: site.reference_order_qty || 1,
        priority: level === 'critical' ? 'high' : 'low',
        note: `Auto-flagged from end-of-day stock check (${level}). Usual source: ${sourceName}.`,
        requested_by: performedBy || null,
      }]);
    }));

    return {
      checkId: check.id,
      flaggedCount: flaggedLines.length,
      transferCount: transferLines.length,
      supplierCount: flaggedLines.length - transferLines.length,
    };
  },

  // ── Production Planning (R-Prod) ────────────────────────────────────────────

  async getProductionSites(orgId) {
    const { data, error } = await supabase
      .from('production_sites')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createProductionSite(orgId, name) {
    const { data, error } = await supabase
      .from('production_sites')
      .insert([{ org_id: orgId, name }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateProductionSite(siteId, updates) {
    const { data, error } = await supabase
      .from('production_sites')
      .update(updates)
      .eq('id', siteId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteProductionSite(siteId) {
    const { error } = await supabase
      .from('production_sites')
      .delete()
      .eq('id', siteId);
    if (error) throw error;
  },

  async getProductionChannels(orgId) {
    const { data, error } = await supabase
      .from('production_channels')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createProductionChannel(orgId, siteId, name) {
    const { data, error } = await supabase
      .from('production_channels')
      .insert([{ org_id: orgId, site_id: siteId, name }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateProductionChannel(channelId, updates) {
    const { data, error } = await supabase
      .from('production_channels')
      .update(updates)
      .eq('id', channelId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteProductionChannel(channelId) {
    const { error } = await supabase
      .from('production_channels')
      .delete()
      .eq('id', channelId);
    if (error) throw error;
  },

  async getProductionItems(orgId) {
    const { data, error } = await supabase
      .from('production_items')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createProductionItem(orgId, item) {
    const { data, error } = await supabase
      .from('production_items')
      .insert([{ ...item, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateProductionItem(itemId, updates) {
    const { data, error } = await supabase
      .from('production_items')
      .update(updates)
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteProductionItem(itemId) {
    const { error } = await supabase
      .from('production_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  async getProductionPlan(orgId, date) {
    const { data, error } = await supabase
      .from('production_plan_entries')
      .select('*')
      .eq('org_id', orgId)
      .eq('plan_date', date);
    if (error) throw error;
    return data || [];
  },

  // Every entry (every site/channel) across a date range — the caller sums
  // across channels itself, since insights are combined-across-sites totals.
  async getProductionPlanRange(orgId, startDate, endDate) {
    const { data, error } = await supabase
      .from('production_plan_entries')
      .select('item_id, channel_id, plan_date, qty')
      .eq('org_id', orgId)
      .gte('plan_date', startDate)
      .lte('plan_date', endDate);
    if (error) throw error;
    return data || [];
  },

  async setProductionPlanQty(orgId, userId, { itemId, channelId, date, qty }) {
    const { data, error } = await supabase
      .from('production_plan_entries')
      .upsert(
        [{
          org_id: orgId,
          item_id: itemId,
          channel_id: channelId,
          plan_date: date,
          qty,
          updated_by: userId,
          updated_at: new Date().toISOString(),
        }],
        { onConflict: 'item_id,channel_id,plan_date' }
      )
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async getProductionDayLock(orgId, siteId, date) {
    const { data, error } = await supabase
      .from('production_day_locks')
      .select('*')
      .eq('org_id', orgId)
      .eq('site_id', siteId)
      .eq('plan_date', date)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  async setProductionDayLock(orgId, userId, siteId, date) {
    const { data, error } = await supabase
      .from('production_day_locks')
      .upsert(
        [{ org_id: orgId, site_id: siteId, plan_date: date, locked_by: userId, locked_at: new Date().toISOString() }],
        { onConflict: 'site_id,plan_date' }
      )
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async clearProductionDayLock(siteId, date) {
    const { error } = await supabase
      .from('production_day_locks')
      .delete()
      .eq('site_id', siteId)
      .eq('plan_date', date);
    if (error) throw error;
  },

  // Production Order (per site/date, opt-in ranking) -- items not in this
  // list simply fall in after, in normal category order. A "50/50 split"
  // is just two rows for the same item_id, each with its own sort_order
  // and share_pct. The whole list is replaced on every save (delete then
  // re-insert in order) rather than diffed, since edits here are
  // low-frequency admin actions, not per-keystroke.
  async getProductionPriority(orgId, siteId, date) {
    const { data, error } = await supabase
      .from('production_priority')
      .select('*')
      .eq('org_id', orgId)
      .eq('site_id', siteId)
      .eq('plan_date', date)
      .order('sort_order', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async saveProductionPriority(orgId, userId, siteId, date, rows) {
    const { error: delError } = await supabase
      .from('production_priority')
      .delete()
      .eq('site_id', siteId)
      .eq('plan_date', date);
    if (delError) throw delError;
    if (rows.length === 0) return [];
    const { data, error } = await supabase
      .from('production_priority')
      .insert(rows.map((r, idx) => ({
        org_id: orgId,
        site_id: siteId,
        plan_date: date,
        item_id: r.itemId,
        share_pct: r.sharePct ?? 100,
        sort_order: idx,
        updated_by: userId,
        updated_at: new Date().toISOString(),
      })))
      .select();
    if (error) throw error;
    return data;
  },

  // ── Recipes & COGS (R-Recipe) ───────────────────────────────────────────────

  async getRecipeComponents(orgId) {
    const { data, error } = await supabase
      .from('recipe_components')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createRecipeComponent(orgId, component) {
    const { data, error } = await supabase
      .from('recipe_components')
      .insert([{ ...component, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateRecipeComponent(componentId, updates) {
    const { data, error } = await supabase
      .from('recipe_components')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', componentId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteRecipeComponent(componentId) {
    const { error } = await supabase
      .from('recipe_components')
      .delete()
      .eq('id', componentId);
    if (error) throw error;
  },

  // All component lines for an org in one query — cheap at this scale and
  // avoids N+1 fetches when computing every component's cost at once.
  async getRecipeComponentLines(orgId) {
    const { data, error } = await supabase
      .from('recipe_component_lines')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createRecipeComponentLine(orgId, line) {
    const { data, error } = await supabase
      .from('recipe_component_lines')
      .insert([{ ...line, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateRecipeComponentLine(lineId, updates) {
    const { data, error } = await supabase
      .from('recipe_component_lines')
      .update(updates)
      .eq('id', lineId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteRecipeComponentLine(lineId) {
    const { error } = await supabase
      .from('recipe_component_lines')
      .delete()
      .eq('id', lineId);
    if (error) throw error;
  },

  async getRecipeMenuItemLines(orgId) {
    const { data, error } = await supabase
      .from('recipe_menu_item_lines')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createRecipeMenuItemLine(orgId, line) {
    const { data, error } = await supabase
      .from('recipe_menu_item_lines')
      .insert([{ ...line, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateRecipeMenuItemLine(lineId, updates) {
    const { data, error } = await supabase
      .from('recipe_menu_item_lines')
      .update(updates)
      .eq('id', lineId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteRecipeMenuItemLine(lineId) {
    const { error } = await supabase
      .from('recipe_menu_item_lines')
      .delete()
      .eq('id', lineId);
    if (error) throw error;
  },

  // ── R-Recipe: category-level packaging rules ────────────────────────────────

  async getCategoryPackagingLines(orgId) {
    const { data, error } = await supabase
      .from('category_packaging_lines')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createCategoryPackagingLine(orgId, line) {
    const { data, error } = await supabase
      .from('category_packaging_lines')
      .insert([{ ...line, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateCategoryPackagingLine(lineId, updates) {
    const { data, error } = await supabase
      .from('category_packaging_lines')
      .update(updates)
      .eq('id', lineId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteCategoryPackagingLine(lineId) {
    const { error } = await supabase
      .from('category_packaging_lines')
      .delete()
      .eq('id', lineId);
    if (error) throw error;
  },

  async getMenuItemPackagingExclusions(orgId) {
    const { data, error } = await supabase
      .from('menu_item_packaging_exclusions')
      .select('*')
      .eq('org_id', orgId);
    if (error) throw error;
    return data || [];
  },

  async addMenuItemPackagingExclusion(orgId, itemId, stockItemId) {
    const { data, error } = await supabase
      .from('menu_item_packaging_exclusions')
      .insert([{ org_id: orgId, item_id: itemId, stock_item_id: stockItemId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async removeMenuItemPackagingExclusion(exclusionId) {
    const { error } = await supabase
      .from('menu_item_packaging_exclusions')
      .delete()
      .eq('id', exclusionId);
    if (error) throw error;
  },

  // ── Drinks Guide (R-Barista) ─────────────────────────────────────────────────
  // Procedural steps only -- ingredients/quantities are always read live
  // from R-Recipe's recipe_menu_item_lines, never duplicated here.

  async getDrinkGuides(orgId) {
    const { data, error } = await supabase
      .from('drink_guides')
      .select('*')
      .eq('org_id', orgId)
      .eq('active', true);
    if (error) throw error;
    return data || [];
  },

  async getDrinkGuideSteps(orgId, guideIds) {
    if (!guideIds || guideIds.length === 0) return [];
    const { data, error } = await supabase
      .from('drink_guide_steps')
      .select('*')
      .eq('org_id', orgId)
      .in('guide_id', guideIds)
      .order('step_number', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  // Saving a guide never edits it in place: the previous active version
  // (if any) is archived, and the new step list is inserted as a fresh
  // version, so old guides stay in the table instead of being overwritten.
  // A guide's subject is either a menu item (productionItemId) or a
  // recipe_component (componentId, e.g. a Cold Foam batch) -- exactly
  // one is ever passed.
  async saveDrinkGuide(orgId, { productionItemId, componentId, steps, previousGuideId, previousVersion, userId }) {
    if (previousGuideId) {
      const { error: archiveError } = await supabase
        .from('drink_guides')
        .update({ active: false, archived_at: new Date().toISOString() })
        .eq('id', previousGuideId);
      if (archiveError) throw archiveError;
    }

    const { data: guide, error: guideError } = await supabase
      .from('drink_guides')
      .insert([{
        org_id: orgId,
        production_item_id: productionItemId || null,
        component_id: componentId || null,
        version: (previousVersion || 0) + 1,
        active: true,
        created_by: userId || null,
      }])
      .select()
      .single();
    if (guideError) throw guideError;

    const rows = steps
      .map(s => s.trim())
      .filter(Boolean)
      .map((text, i) => ({ org_id: orgId, guide_id: guide.id, step_number: i + 1, instruction_text: text }));

    if (rows.length) {
      const { error: stepsError } = await supabase.from('drink_guide_steps').insert(rows);
      if (stepsError) throw stepsError;
    }

    return guide;
  },

  // ── Crystal Ball: sales history & forecast settings ─────────────────────────

  async getSalesHistory(orgId) {
    let allData = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
      const { data, error } = await supabase
        .from('sales_history')
        .select('*')
        .eq('org_id', orgId)
        // Tie-break on id: ~70 rows share each sale_date, and paging by
        // offset over a non-unique sort can skip or repeat rows at a
        // page boundary.
        .order('sale_date', { ascending: true })
        .order('id', { ascending: true })
        .range(page * pageSize, (page + 1) * pageSize - 1);
      if (error) throw error;

      if (data && data.length > 0) {
        allData = allData.concat(data);
        hasMore = data.length === pageSize;
        page++;
      } else {
        hasMore = false;
      }
    }
    return allData;
  },

  // Upserts on (org_id, sale_date, item_id, channel) -- safe to re-run an
  // import that overlaps previously-imported dates.
  async bulkUpsertSalesHistory(orgId, rows) {
    if (rows.length === 0) return [];
    const payload = rows.map(r => ({ ...r, org_id: orgId, channel: r.channel || 'pos' }));
    const { data, error } = await supabase
      .from('sales_history')
      .upsert(payload, { onConflict: 'org_id,sale_date,item_id,channel' })
      .select();
    if (error) throw error;
    return data || [];
  },

  async deleteSalesHistoryRow(rowId) {
    const { error } = await supabase
      .from('sales_history')
      .delete()
      .eq('id', rowId);
    if (error) throw error;
  },

  async getCrystalBallSettings(orgId) {
    const { data, error } = await supabase
      .from('crystal_ball_settings')
      .select('*')
      .eq('org_id', orgId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  async upsertCrystalBallSettings(orgId, updates) {
    const { data, error } = await supabase
      .from('crystal_ball_settings')
      .upsert({ ...updates, org_id: orgId, updated_at: new Date().toISOString() }, { onConflict: 'org_id' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // ── R-Topline (Business Analytics / P&L) ────────────────────────────────────
  // Generic metrics store -- one row per (tab, section, metric), each holding
  // its whole weekly time series as a `{ "YYYY-MM-DD": value }` JSONB object.
  // Mirrors the source analytics spreadsheet's own tabs (Revenue / Costs /
  // Customer / Budget) exactly rather than modelling each metric as a bespoke
  // column, so every KPI the sheet ever tracked lives in R-Shift without a
  // schema change per metric.
  async getAnalyticsMetrics(orgId, tab) {
    const { data, error } = await supabase
      .from('analytics_metrics')
      .select('section, metric, series')
      .eq('org_id', orgId)
      .eq('tab', tab);
    if (error) throw error;
    return data || [];
  },

  // Raw per-item sales rows for a date range, across every channel -- the
  // analytics_metrics tables only carry pre-aggregated weekly KPIs, so
  // anything at item granularity (e.g. "what's actually moving") reads
  // straight from sales_history instead and aggregates client-side.
  // Paginated: a multi-week range easily exceeds PostgREST's default
  // 1000-row cap, which would otherwise silently truncate the result.
  async getItemSalesByRange(orgId, startDate, endDate) {
    const PAGE = 1000;
    let all = [];
    let from = 0;
    for (;;) {
      const { data, error } = await supabase
        .from('sales_history')
        .select('item_id, sale_date, channel, qty, revenue')
        .eq('org_id', orgId)
        .gte('sale_date', startDate)
        .lte('sale_date', endDate)
        .range(from, from + PAGE - 1);
      if (error) throw error;
      all = all.concat(data || []);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    return all;
  },

  // ── Transfer Hub ─────────────────────────────────────────────────────────────
  // Deliberately separate from stock_item_sites' "Request Transfer" status --
  // this is its own worklist, not tied to a stocktake count. SKUs come from
  // the shared stock_items catalog; sites come from the shared locations
  // table -- Transfer Hub doesn't own either.

  async getTransferRequests(orgId) {
    // Priority ascending puts 'high' before 'low' alphabetically -- the
    // only two values, so this stays correct without a custom order.
    const { data, error } = await supabase
      .from('transfer_requests')
      .select('*')
      .eq('org_id', orgId)
      .order('priority', { ascending: true })
      .order('requested_at', { ascending: false });
    if (error) throw error;
    return data || [];
  },

  // Exactly one of itemId/componentId should be set -- a request is either
  // a raw stock SKU or a prepared recipe component (e.g. "Pickled Onion").
  async createTransferRequest(orgId, { itemId, componentId, locationId, quantity, quantityUnit, priority, note, requestedBy }) {
    const { data, error } = await supabase
      .from('transfer_requests')
      .insert([{
        org_id: orgId,
        stock_item_id: itemId || null,
        component_id: componentId || null,
        requesting_location_id: locationId,
        quantity,
        quantity_unit: quantityUnit || null,
        priority: priority === 'high' ? 'high' : 'low',
        note: note || null,
        requested_by: requestedBy || null,
      }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async fulfillTransferRequest(requestId, { sourceLocationId, actionedBy }) {
    const { data, error } = await supabase
      .from('transfer_requests')
      .update({
        status: 'fulfilled',
        source_location_id: sourceLocationId,
        actioned_by: actionedBy || null,
        actioned_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', requestId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async cancelTransferRequest(requestId, actionedBy) {
    const { data, error } = await supabase
      .from('transfer_requests')
      .update({
        status: 'cancelled',
        actioned_by: actionedBy || null,
        actioned_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', requestId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Toggle, not a one-way flag -- the sending site's stock can arrive
  // later, at which point whoever's actioning the queue un-flags it.
  async flagTransferNeedsOrdering(requestId, { value, flaggedByName }) {
    const { data, error } = await supabase
      .from('transfer_requests')
      .update({
        needs_ordering: value,
        needs_ordering_at: value ? new Date().toISOString() : null,
        needs_ordering_by_name: value ? (flaggedByName || null) : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', requestId)
      .select()
      .single();
    if (error) throw error;

    // Carry the flag into Stocktake (R-Stock -> Stocktake) so it reads the
    // same as a staff Stock Check "Urgent" tap -- this needs ordering at
    // whichever site would have SUPPLIED the transfer, not the requesting
    // site itself (e.g. Bourke requests, Crown orders in), so flag every
    // other site that carries the item, not the requesting location. Only
    // for stock SKUs, and only sites that actually carry it.
    if (data?.stock_item_id) {
      const { data: siteRows } = await supabase
        .from('stock_item_sites')
        .select('id')
        .eq('item_id', data.stock_item_id)
        .neq('location_id', data.requesting_location_id);
      if (siteRows && siteRows.length > 0) {
        await supabase.from('stock_item_sites').update({
          staff_flag_level: value ? 'order_soon' : null,
          staff_flagged_at: value ? new Date().toISOString() : null,
          staff_flagged_by_name: value ? (flaggedByName || null) : null,
          updated_at: new Date().toISOString(),
        }).in('id', siteRows.map(r => r.id));
      }
    }

    return data;
  },

  // ── Catering (R-Cater) ───────────────────────────────────────────────────────

  // Every catering job for the org, oldest first -- job volume is low enough
  // (dozens, not thousands) that the whole list loads in one query, grouped
  // client-side into the week-by-week feed R-Cater's main view renders.
  async getCateringJobs(orgId) {
    const { data, error } = await supabase
      .from('catering_jobs')
      .select('*')
      .eq('org_id', orgId)
      .order('job_date', { ascending: true })
      .order('ready_by', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createCateringJob(orgId, userId, job) {
    const { data, error } = await supabase
      .from('catering_jobs')
      .insert([{ ...job, org_id: orgId, created_by: userId, updated_by: userId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateCateringJob(jobId, userId, updates) {
    const { data, error } = await supabase
      .from('catering_jobs')
      .update({ ...updates, updated_by: userId, updated_at: new Date().toISOString() })
      .eq('id', jobId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteCateringJob(jobId) {
    const { error } = await supabase
      .from('catering_jobs')
      .delete()
      .eq('id', jobId);
    if (error) throw error;
  },

  // Catering platter items ("SamCat" library) -- each is a whole catering
  // unit (a wrap, a roll, a whole focaccia) with its own catering-specific
  // ingredient recipe (catering_item_lines), independent of that item's
  // regular in-store recipe (recipe_menu_item_lines) since a catering batch
  // often uses a different per-unit quantity. Optionally linked back to a
  // production_item so the library can seed a new item's recipe by copying
  // the in-store one as a starting point.
  async getCateringItems(orgId) {
    const { data, error } = await supabase
      .from('catering_items')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createCateringItem(orgId, item) {
    const { data, error } = await supabase
      .from('catering_items')
      .insert([{ ...item, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateCateringItem(itemId, updates) {
    const { data, error } = await supabase
      .from('catering_items')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteCateringItem(itemId) {
    const { error } = await supabase
      .from('catering_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  // All catering item recipe lines for an org in one query, same pattern as
  // getRecipeComponentLines -- cheap at this scale, avoids N+1 per item.
  async getCateringItemLines(orgId) {
    const { data, error } = await supabase
      .from('catering_item_lines')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createCateringItemLine(orgId, line) {
    const { data, error } = await supabase
      .from('catering_item_lines')
      .insert([{ ...line, org_id: orgId }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateCateringItemLine(lineId, updates) {
    const { data, error } = await supabase
      .from('catering_item_lines')
      .update(updates)
      .eq('id', lineId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteCateringItemLine(lineId) {
    const { error } = await supabase
      .from('catering_item_lines')
      .delete()
      .eq('id', lineId);
    if (error) throw error;
  },

  // ── Daily Checklists ─────────────────────────────────────────────────────────
  // checklist_items is the editable per-site, per-type (opening/closing) master
  // list; checklist_runs/checklist_run_items are the actual daily record, always
  // written by the public no-login page (see supabase/functions/public-checklists)
  // -- the admin app only ever reads them, for the history view.

  async getChecklistItems(orgId) {
    const { data, error } = await supabase
      .from('checklist_items')
      .select('*')
      .eq('org_id', orgId)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data || [];
  },

  async createChecklistItem(orgId, { siteId, type, name, details, sortOrder }) {
    const { data, error } = await supabase
      .from('checklist_items')
      .insert([{ org_id: orgId, site_id: siteId, type, name, details: details || null, sort_order: sortOrder ?? 0 }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async updateChecklistItem(itemId, updates) {
    const { data, error } = await supabase
      .from('checklist_items')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteChecklistItem(itemId) {
    const { error } = await supabase
      .from('checklist_items')
      .delete()
      .eq('id', itemId);
    if (error) throw error;
  },

  async getChecklistRuns(orgId) {
    const { data, error } = await supabase
      .from('checklist_runs')
      .select('*')
      .eq('org_id', orgId)
      .order('run_date', { ascending: false });
    if (error) throw error;
    return data || [];
  },

  async getChecklistRunItems(runId) {
    const { data, error } = await supabase
      .from('checklist_run_items')
      .select('*')
      .eq('run_id', runId)
      .order('sort_order', { ascending: true });
    if (error) throw error;
    return data || [];
  },
};
