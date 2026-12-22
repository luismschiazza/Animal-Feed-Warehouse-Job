import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ClientSession, Connection, Model, QueryFilter, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { AuditEvent } from '@/common/audit/security-audit.schema';
import { SecurityAuditService } from '@/common/audit/security-audit.service';
import { PolicyAction, PolicyResource, PolicySubject } from '@/common/authorization/policy.types';
import { ScopedResourcesService } from '@/common/authorization/scoped-resources.service';
import { observedEndSession, observedTransaction } from '@/common/bootstrap/database-work';
import { CreateProductDto } from '../dtos/validation/create-product.dto';
import { ListProductsDto } from '../dtos/validation/list-products.dto';
import { LEGACY_PRODUCT_REVISION, UpdateProductDto } from '../dtos/validation/update-product.dto';
import { Product, verifyProductIndexes } from '../schemas/product.schema';

const createFields = [
  'sku',
  'name',
  'description',
  'brand',
  'category',
  'targetSpecies',
  'saleUnit',
  'priceCents',
  'packageWeightGrams',
  'status',
];
const updateFields = createFields.filter((field) => !['sku', 'saleUnit'].includes(field));
const productConflictMessages = {
  PRODUCT_DUPLICATE_SKU: 'SKU already exists in this organization',
  PRODUCT_STALE_REVISION: 'Product revision is outdated',
} as const;

function productConflict(code: keyof typeof productConflictMessages) {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    message: productConflictMessages[code],
    error: 'Conflict',
    code,
  });
}

@Injectable()
export class ProductsService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Product.name) private readonly products: Model<Product>,
    private readonly resources: ScopedResourcesService,
    private readonly audit: SecurityAuditService,
  ) {}

  // Service boundary as well as HTTP DTOs: no direct caller can mass-assign authority/operators.
  private data<T extends object>(type: new () => T, raw: unknown, allowed: string[]): T {
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.includes(key))
    )
      throw new BadRequestException('Invalid product fields');
    const data = plainToInstance(type, raw, { enableImplicitConversion: false });
    if (
      validateSync(data, { whitelist: true, forbidNonWhitelisted: true, forbidUnknownValues: true })
        .length
    )
      throw new BadRequestException('Invalid product data');
    return data;
  }

  private scope(actor: PolicySubject, id?: string): QueryFilter<Product> {
    if (id !== undefined && !/^[a-f0-9]{24}$/i.test(id))
      throw new BadRequestException('Invalid product ID');
    return {
      ...(id ? { _id: new Types.ObjectId(id) } : {}),
      organizationId: new Types.ObjectId(actor.organizationId),
      ownerId: { $type: 'objectId' },
      createdBy: { $type: 'objectId' },
      accessState: { $in: ['active', 'locked'] },
      archivedAt: null,
    };
  }

  private async execute<T>(
    action: PolicyAction,
    subject: PolicySubject,
    id: string | undefined,
    work: (actor: PolicySubject) => Promise<T>,
  ) {
    let actor: PolicySubject;
    try {
      ({ actor } = await this.resources.authorize(PolicyResource.PRODUCT, action, subject, id));
      return await work(actor);
    } catch (error) {
      // Classify the public outcome before journaling: a duplicate SKU is a denied
      // business operation (409), not an internal storage error. Never journal raw Mongo data.
      const outcome =
        error instanceof HttpException
          ? error
          : error?.code === 11000
            ? productConflict('PRODUCT_DUPLICATE_SKU')
            : error?.name === 'ValidationError'
              ? new BadRequestException('Invalid product data')
              : new ServiceUnavailableException('Product operation unavailable');
      await this.audit.record(AuditEvent.PRODUCT, this.audit.result(outcome), 'service', actor, {
        resource: PolicyResource.PRODUCT,
        action,
        targetId: id,
      });
      throw outcome;
    }
  }

  private async write<T>(
    action: PolicyAction,
    subject: PolicySubject,
    id: string | undefined,
    work: (actor: PolicySubject, session: ClientSession) => Promise<T>,
  ) {
    return this.execute(action, subject, id, async () => {
      await verifyProductIndexes(this.products); // deliberate operator DDL only; never cache missing/dropped index
      const session = await this.connection.startSession();
      try {
        return await observedTransaction(
          session,
          async () => {
            // Revalidate on every driver callback retry, not just at route/first attempt.
            const { actor } = await this.resources.authorize(
              PolicyResource.PRODUCT,
              action,
              subject,
              id,
            );
            const result = await work(actor, session);
            await this.audit.record(
              AuditEvent.PRODUCT,
              'allowed',
              'service',
              actor,
              {
                resource: PolicyResource.PRODUCT,
                action,
                targetId: id ?? (result as any)._id.toString(),
              },
              session,
            );
            return result;
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
            readPreference: 'primary',
          },
        );
      } finally {
        await observedEndSession(session);
      }
    });
  }

  create(raw: CreateProductDto, subject: PolicySubject) {
    const id = new Types.ObjectId(); // stable across transaction callback retries
    return this.write(PolicyAction.CREATE, subject, undefined, async (actor, session) => {
      const data = this.data(CreateProductDto, raw, createFields);
      const [product] = await this.products.create(
        [
          {
            ...data,
            sku: data.sku.toUpperCase(),
            _id: id,
            organizationId: new Types.ObjectId(actor.organizationId),
            ownerId: new Types.ObjectId(actor.id),
            createdBy: new Types.ObjectId(actor.id),
            accessState: 'active',
          },
        ],
        { session },
      );
      return product;
    });
  }

  list(raw: ListProductsDto, subject: PolicySubject) {
    return this.execute(PolicyAction.LIST, subject, undefined, async (actor) => {
      const query = this.data(ListProductsDto, raw, [
        'limit',
        'before',
        'sku',
        'status',
        'targetSpecies',
      ]);
      const scope = {
        ...this.scope(actor),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.targetSpecies === undefined ? {} : { targetSpecies: query.targetSpecies }),
      };
      if (query.sku !== undefined) {
        if (query.before !== undefined)
          throw new BadRequestException('SKU cannot be combined with before');
        const product = await this.products
          .findOne({ ...scope, sku: query.sku.toUpperCase() })
          .collation({ locale: 'simple' })
          .lean();
        return { items: product ? [product] : [], nextCursor: null };
      }
      const rows = await this.products
        .find({
          ...scope,
          ...(query.before ? { _id: { $lt: new Types.ObjectId(query.before) } } : {}),
        })
        .sort({ _id: -1 })
        .limit(query.limit + 1)
        .lean();
      const more = rows.length > query.limit,
        items = rows.slice(0, query.limit);
      return { items, nextCursor: more ? items[items.length - 1]._id.toString() : null };
    });
  }

  get(id: string, subject: PolicySubject) {
    return this.execute(PolicyAction.READ, subject, id, async (actor) => {
      const product = await this.products.findOne(this.scope(actor, id)).lean();
      if (!product) throw new NotFoundException('Product not found');
      return product;
    });
  }

  update(id: string, raw: UpdateProductDto, subject: PolicySubject) {
    return this.write(PolicyAction.UPDATE, subject, id, async (actor, session) => {
      const { expectedRevision, ...data } = this.data(UpdateProductDto, raw, [
        ...updateFields,
        'expectedRevision',
      ]);
      if (!Object.values(data).some((value) => value !== undefined))
        throw new BadRequestException('Empty product update');
      const scope = { ...this.scope(actor, id), accessState: 'active' as const };
      const product = await this.products.findOneAndUpdate(
        {
          ...scope,
          ...(expectedRevision === undefined
            ? {}
            : {
                revision:
                  expectedRevision === LEGACY_PRODUCT_REVISION
                    ? { $exists: false }
                    : expectedRevision,
              }),
        },
        { $set: { ...data, revision: randomUUID() } },
        { new: true, runValidators: true, session },
      );
      if (product) return product;
      if (expectedRevision !== undefined && (await this.products.exists(scope).session(session)))
        throw productConflict('PRODUCT_STALE_REVISION');
      throw new ForbiddenException('Product access denied');
    });
  }

  archive(id: string, subject: PolicySubject) {
    return this.write(PolicyAction.DELETE, subject, id, async (actor, session) => {
      const product = await this.products.findOneAndUpdate(
        { ...this.scope(actor, id), accessState: 'active' },
        { $set: { archivedAt: new Date(), revision: randomUUID() } },
        { new: true, runValidators: true, session },
      );
      if (!product) throw new ForbiddenException('Product access denied');
      return product;
    });
  }
}
