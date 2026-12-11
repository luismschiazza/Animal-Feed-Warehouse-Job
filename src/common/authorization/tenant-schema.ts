import { Schema, SchemaTypes } from 'mongoose';

export function addTenantFields(schema: Schema) {
  schema.add({
    organizationId: {
      type: SchemaTypes.ObjectId,
      ref: 'Organization',
      required: true,
      immutable: true,
    },
    ownerId: { type: SchemaTypes.ObjectId, ref: 'User', required: true, immutable: true },
    createdBy: { type: SchemaTypes.ObjectId, ref: 'User', required: true, immutable: true },
    accessState: { type: String, enum: ['active', 'locked'], required: true, default: 'active' },
  });
  schema.index({ organizationId: 1, _id: 1 });
}
