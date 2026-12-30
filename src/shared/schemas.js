/**
 * Zero-dependency strict schema validator + shared API / tool JSON schemas.
 * Enforces types, enums, min/max, pattern, required keys, and additionalProperties: false.
 */

export function validateSchema(schema, value, path = '$') {
  const errors = [];

  if (!schema || typeof schema !== 'object') {
    return { ok: true, errors };
  }

  if (schema.nullable && value === null) {
    return { ok: true, errors };
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
    return { ok: false, errors };
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.join(', ')}]`);
    return { ok: false, errors };
  }

  const expectedType = schema.type;
  if (expectedType === 'string') {
    if (typeof value !== 'string') {
      errors.push(`${path}: expected string, got ${typeof value}`);
    } else {
      if (schema.minLength !== undefined && value.trim().length < schema.minLength) {
        errors.push(`${path}: string length must be >= ${schema.minLength}`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push(`${path}: string length must be <= ${schema.maxLength}`);
      }
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
        errors.push(`${path}: string does not match pattern ${schema.pattern}`);
      }
    }
  } else if (expectedType === 'number' || expectedType === 'integer') {
    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
      errors.push(`${path}: expected finite ${expectedType}, got ${typeof value}`);
    } else {
      if (expectedType === 'integer' && !Number.isInteger(value)) {
        errors.push(`${path}: expected integer, got ${value}`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        errors.push(`${path}: must be >= ${schema.minimum}, got ${value}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        errors.push(`${path}: must be <= ${schema.maximum}, got ${value}`);
      }
    }
  } else if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') {
      errors.push(`${path}: expected boolean, got ${typeof value}`);
    }
  } else if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${typeof value}`);
    } else {
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push(`${path}: array length must be >= ${schema.minItems}`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push(`${path}: array length must be <= ${schema.maxItems}`);
      }
      if (schema.items) {
        value.forEach((item, idx) => {
          const res = validateSchema(schema.items, item, `${path}[${idx}]`);
          errors.push(...res.errors);
        });
      }
    }
  } else if (expectedType === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    } else {
      const props = schema.properties || {};
      const required = schema.required || [];
      for (const reqKey of required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}.${reqKey}: required field missing`);
        }
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(props, key)) {
            errors.push(`${path}.${key}: unexpected property`);
          }
        }
      }
      for (const [key, propSchema] of Object.entries(props)) {
        if (Object.hasOwn(value, key) && value[key] !== undefined) {
          const res = validateSchema(propSchema, value[key], `${path}.${key}`);
          errors.push(...res.errors);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function assertValid(schema, value, label = 'payload') {
  const res = validateSchema(schema, value, label);
  if (!res.ok) {
    const err = new Error(`Schema validation failed: ${res.errors.join('; ')}`);
    err.statusCode = 400;
    err.code = 'VALIDATION_ERROR';
    err.details = res.errors;
    throw err;
  }
  return value;
}

export const ROLES = ['partner', 'ops', 'technician', 'driver', 'agent', 'system'];
export const HUMAN_ROLES = ['partner', 'ops', 'technician'];
export const FAULT_CATEGORIES = [
  'CHARGER_FAULT',
  'POWER_OUTAGE',
  'BATTERY_NOT_CHARGING',
  'THERMAL_ALERT',
  'CONNECTOR_ISSUE',
  'NETWORK_OFFLINE',
];
export const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export const SCHEMAS = {
  createIncident: {
    type: 'object',
    additionalProperties: false,
    required: ['station_id', 'affected_bay_ids', 'category', 'title', 'description', 'reporter_role', 'reporter_name'],
    properties: {
      station_id: { type: 'string', minLength: 3, maxLength: 40 },
      affected_bay_ids: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: { type: 'string', minLength: 1, maxLength: 20 },
      },
      category: { type: 'string', enum: FAULT_CATEGORIES },
      severity: { type: 'string', enum: SEVERITIES },
      title: { type: 'string', minLength: 5, maxLength: 140 },
      description: { type: 'string', minLength: 5, maxLength: 2000 },
      reporter_role: { type: 'string', enum: ['partner', 'ops', 'technician', 'driver'] },
      reporter_name: { type: 'string', minLength: 2, maxLength: 80 },
      symptoms: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 80 } },
      force_new: { type: 'boolean' },
      force_reason: { type: 'string', maxLength: 300 },
    },
  },

  submitInfo: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name', 'answers'],
    properties: {
      actor_role: { type: 'string', enum: HUMAN_ROLES },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      answers: {
        type: 'object',
        additionalProperties: true,
        required: [],
        properties: {
          led_color: { type: 'string', maxLength: 60 },
          breaker_status: { type: 'string', maxLength: 60 },
          burnt_odor_or_smoke: { type: 'string', maxLength: 60 },
          physical_damage: { type: 'string', maxLength: 120 },
          other_bays_working: { type: 'string', maxLength: 60 },
          battery_swollen_or_hot: { type: 'string', maxLength: 60 },
          notes: { type: 'string', maxLength: 1000 },
        },
      },
    },
  },

  executeCheck: {
    type: 'object',
    additionalProperties: false,
    required: ['check_id', 'outcome', 'actor_role', 'actor_name'],
    properties: {
      check_id: { type: 'string', minLength: 3, maxLength: 60 },
      outcome: { type: 'string', enum: ['PASS', 'FAIL', 'UNABLE'] },
      actor_role: { type: 'string', enum: HUMAN_ROLES },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      note: { type: 'string', maxLength: 1000 },
    },
  },

  escalateIncident: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name', 'reason'],
    properties: {
      actor_role: { type: 'string', enum: ['partner', 'ops', 'technician', 'agent'] },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      reason: { type: 'string', minLength: 5, maxLength: 1000 },
      safety_flag: { type: 'boolean' },
      priority: { type: 'string', enum: ['P1_SAFETY', 'P2_URGENT', 'P3_STANDARD'] },
    },
  },

  assignTechnician: {
    type: 'object',
    additionalProperties: false,
    required: ['assigned_by', 'assigned_by_role', 'technician_name'],
    properties: {
      assigned_by: { type: 'string', minLength: 2, maxLength: 80 },
      assigned_by_role: { type: 'string', const: 'ops' },
      technician_name: { type: 'string', minLength: 2, maxLength: 80 },
      eta_minutes: { type: 'integer', minimum: 5, maximum: 240 },
      notes: { type: 'string', maxLength: 500 },
    },
  },

  startRepair: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name'],
    properties: {
      actor_role: { type: 'string', enum: ['technician', 'ops'] },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      note: { type: 'string', maxLength: 600 },
    },
  },

  recordRepairEvidence: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name', 'summary'],
    properties: {
      actor_role: { type: 'string', enum: HUMAN_ROLES },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      summary: { type: 'string', minLength: 5, maxLength: 1500 },
      parts_replaced: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 80 } },
      photo_ref: { type: 'string', maxLength: 200 },
      ready_for_verification: { type: 'boolean' },
    },
  },

  runVerification: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name'],
    properties: {
      actor_role: { type: 'string', enum: [...HUMAN_ROLES, 'agent'] },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      mode: { type: 'string', enum: ['AUTO', 'FORCE_PASS', 'FORCE_FAIL', 'FORCE_STALE'] },
      note: { type: 'string', maxLength: 600 },
    },
  },

  confirmClosure: {
    type: 'object',
    additionalProperties: false,
    required: ['confirmed_by', 'role', 'decision', 'attestation', 'verification_check_id'],
    properties: {
      confirmed_by: { type: 'string', minLength: 2, maxLength: 80 },
      verification_check_id: { type: 'string', minLength: 3, maxLength: 60 },
      role: { type: 'string', enum: HUMAN_ROLES },
      decision: { type: 'string', enum: ['APPROVE', 'REJECT'] },
      attestation: { type: 'boolean' },
      note: { type: 'string', maxLength: 800 },
    },
  },

  closeIncident: {
    type: 'object',
    additionalProperties: false,
    required: ['actor_role', 'actor_name'],
    properties: {
      actor_role: { type: 'string', enum: HUMAN_ROLES },
      actor_name: { type: 'string', minLength: 2, maxLength: 80 },
      note: { type: 'string', maxLength: 600 },
    },
  },

  simulateTelemetry: {
    type: 'object',
    additionalProperties: false,
    required: ['station_id'],
    properties: {
      station_id: { type: 'string', minLength: 3, maxLength: 40 },
      bay_id: { type: 'string', maxLength: 20 },
      preset: { type: 'string', enum: ['HEALTHY', 'FAULT_CONNECTOR', 'POWER_OUTAGE', 'THERMAL_SPIKE', 'STALE'] },
      age_minutes: { type: 'integer', minimum: 0, maximum: 240 },
    },
  },

  // Bounded Agent Tool Input Schemas
  tools: {
    read_station_telemetry: {
      type: 'object',
      additionalProperties: false,
      required: ['station_id'],
      properties: {
        station_id: { type: 'string', minLength: 3, maxLength: 40 },
        bay_id: { type: 'string', maxLength: 20 },
      },
    },
    get_approved_checks: {
      type: 'object',
      additionalProperties: false,
      required: ['category'],
      properties: {
        category: { type: 'string', enum: FAULT_CATEGORIES },
      },
    },
    record_check_result: {
      type: 'object',
      additionalProperties: false,
      required: ['incident_id', 'check_id', 'outcome', 'actor_name', 'actor_role'],
      properties: {
        incident_id: { type: 'string', minLength: 3, maxLength: 60 },
        check_id: { type: 'string', minLength: 3, maxLength: 60 },
        outcome: { type: 'string', enum: ['PASS', 'FAIL', 'UNABLE'] },
        actor_name: { type: 'string', minLength: 2, maxLength: 80 },
        actor_role: { type: 'string', enum: HUMAN_ROLES },
        note: { type: 'string', maxLength: 1000 },
      },
    },
    update_bay_availability: {
      type: 'object',
      additionalProperties: false,
      required: ['station_id', 'bay_ids', 'status', 'reason'],
      properties: {
        station_id: { type: 'string', minLength: 3, maxLength: 40 },
        bay_ids: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 20 } },
        status: { type: 'string', enum: ['UNAVAILABLE', 'DEGRADED', 'LOCKED_SAFETY', 'AVAILABLE'] },
        reason: { type: 'string', minLength: 3, maxLength: 300 },
        verification_passed: { type: 'boolean' },
      },
    },
    find_driver_alternatives: {
      type: 'object',
      additionalProperties: false,
      required: ['origin_station_id'],
      properties: {
        origin_station_id: { type: 'string', minLength: 3, maxLength: 40 },
        min_charged_batteries: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
    prepare_technician_handoff: {
      type: 'object',
      additionalProperties: false,
      required: ['incident_id', 'priority', 'reason'],
      properties: {
        incident_id: { type: 'string', minLength: 3, maxLength: 60 },
        priority: { type: 'string', enum: ['P1_SAFETY', 'P2_URGENT', 'P3_STANDARD'] },
        reason: { type: 'string', minLength: 5, maxLength: 1000 },
        required_skills: { type: 'array', maxItems: 6, items: { type: 'string', minLength: 2, maxLength: 60 } },
        safety_precautions: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 2, maxLength: 160 } },
      },
    },
    run_health_verification_check: {
      type: 'object',
      additionalProperties: false,
      required: ['incident_id', 'station_id', 'bay_ids'],
      properties: {
        incident_id: { type: 'string', minLength: 3, maxLength: 60 },
        station_id: { type: 'string', minLength: 3, maxLength: 40 },
        bay_ids: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 20 } },
        mode: { type: 'string', enum: ['AUTO', 'FORCE_PASS', 'FORCE_FAIL', 'FORCE_STALE'] },
      },
    },
  },
};
