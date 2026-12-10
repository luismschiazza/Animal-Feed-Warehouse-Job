import { Mongoose } from 'mongoose';
import { ProductSchema } from '@/features/products/schemas/product.schema';

describe('Tenant resource schemas', () => {
  it.each([['Product', ProductSchema]] as const)(
    '%s requires immutable BSON organization/owner/creator and bounded lifecycle',
    (name, schema) => {
      for (const field of ['organizationId', 'ownerId', 'createdBy']) {
        expect(schema.paths[field].instance).toBe('ObjectId');
        expect(schema.paths[field].options.immutable).toBe(true);
        expect(schema.paths[field].options.required).toBe(true);
      }
      const model = new Mongoose().model(name, schema);
      const missing = new model().validateSync();
      for (const field of ['organizationId', 'ownerId', 'createdBy'])
        expect(missing.errors[field]).toBeDefined();
      expect(new model({ accessState: 'forged' }).validateSync().errors.accessState).toBeDefined();
    },
  );
});
