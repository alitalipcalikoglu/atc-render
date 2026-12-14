import { Ids } from '@atc-web/atc-service-core/ids';
import { LayoutSchema } from '../domain/layout-schema.js';

/** JSON Schemas for the HTTP surface. */
export class Schemas {
  static name = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' };
  static note = { type: 'string', maxLength: 500 };
  static description = { type: 'string', maxLength: 500 };
  static data = { type: 'object' };
  static pdfa = { type: 'boolean', description: 'Write PDF/A-2b (archival): XMP metadata, sRGB output intent, embedded fonts only.' };

  static sampleData = { type: 'object', description: 'Example data kept with the version; POST /v1/templates/:name/preview renders it when the call sends no data.' };
  static create = { type: 'object', additionalProperties: false, required: ['name', 'layout'], properties: { name: Schemas.name, description: Schemas.description, layout: LayoutSchema.layout, note: Schemas.note, sampleData: Schemas.sampleData } };
  static patch = { type: 'object', additionalProperties: false, required: ['description'], properties: { description: Schemas.description } };
  static version = { type: 'object', additionalProperties: false, required: ['layout'], properties: { layout: LayoutSchema.layout, note: Schemas.note, sampleData: Schemas.sampleData } };
  static templatePreview = { type: 'object', additionalProperties: false, properties: { version: { type: 'integer', minimum: 1 }, data: Schemas.data, pdfa: Schemas.pdfa } };
  static render = {
    type: 'object', additionalProperties: false, required: ['template'],
    properties: { template: Schemas.name, version: { type: 'integer', minimum: 1 }, data: Schemas.data, filename: { type: 'string', minLength: 1, maxLength: 120 }, store: { type: 'boolean' }, pdfa: Schemas.pdfa },
  };
  static preview = { type: 'object', additionalProperties: false, required: ['layout'], properties: { layout: LayoutSchema.layout, data: Schemas.data, pdfa: Schemas.pdfa } };
  static jobParams = { type: 'object', properties: { id: { type: 'string', pattern: Ids.pattern('rnd') } }, required: ['id'] };
  static jobsQuery = { type: 'object', additionalProperties: false, properties: { status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] }, limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: { type: 'string', minLength: 1, maxLength: 512 } } };
  static nameParams = { type: 'object', properties: { name: Schemas.name }, required: ['name'] };
  static versionParams = { type: 'object', properties: { name: Schemas.name, version: { type: 'string', pattern: '^[1-9][0-9]{0,8}$' } }, required: ['name', 'version'] };
}
