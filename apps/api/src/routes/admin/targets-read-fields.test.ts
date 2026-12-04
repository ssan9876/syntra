import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  createTargetRequestSchema,
  ladderSchema,
  targetSystemResponse,
  thresholdsSchema,
  updateTargetRequestSchema,
} from '@syntra/contracts';
import { TARGET_FIELDS } from './targets.js';

/**
 * A client that writes a target setting must be able to read it back: the
 * Terraform provider compares what it wrote with what `GET /targets/:id`
 * answers, and a setting missing from the answer is a difference on every
 * plan. No database: this compares the update schema with the read's field
 * list.
 */

/** Accepted and never returned. */
const WRITE_ONLY = new Set(['bindPassword']);

/** What `PATCH /targets/:id` accepts, under the name `GET /targets/:id` reads it back as. */
function acceptedSettings(): string[] {
  const top = Object.keys(updateTargetRequestSchema.shape).filter(
    (key) => !['ladder', 'thresholds', 'maintenanceWindow'].includes(key) && !WRITE_ONLY.has(key),
  );
  const maintenance = (
    updateTargetRequestSchema.shape.maintenanceWindow as unknown as z.ZodOptional<z.ZodObject<z.ZodRawShape>>
  ).unwrap();
  const window = Object.keys(maintenance.shape).map(
    (key) => `maintenanceWindow${key[0]!.toUpperCase()}${key.slice(1)}`,
  );
  return [...top, ...Object.keys(ladderSchema.shape), ...Object.keys(thresholdsSchema.shape), ...window];
}

describe('GET /targets/:id', () => {
  it('reads back every setting the create and update accept', () => {
    const read = new Set(Object.keys(TARGET_FIELDS));
    expect(acceptedSettings().filter((key) => !read.has(key))).toEqual([]);
    expect(
      Object.keys(createTargetRequestSchema.shape).filter((key) => !WRITE_ONLY.has(key) && !read.has(key)),
    ).toEqual([]);
  });

  it('is published with exactly the fields it returns', () => {
    expect(Object.keys(targetSystemResponse.shape).sort()).toEqual(
      [...Object.keys(TARGET_FIELDS), 'placesAccountsInContainers'].sort(),
    );
  });

  it('never returns the credential or its vault name', () => {
    expect(TARGET_FIELDS).not.toHaveProperty('bindPassword');
    expect(TARGET_FIELDS).not.toHaveProperty('secretName');
  });
});
