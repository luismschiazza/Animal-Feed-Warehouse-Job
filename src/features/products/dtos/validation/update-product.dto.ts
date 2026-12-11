import { ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Matches, ValidateIf } from 'class-validator';
import { CreateProductDto } from './create-product.dto';

export const LEGACY_PRODUCT_REVISION = 'legacy';

const productRevision =
  /^(?:legacy|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;

// SKU and unit are identity/price interpretation, not freely editable catalog fields.
export class UpdateProductDto extends PartialType(
  OmitType(CreateProductDto, ['sku', 'saleUnit'] as const),
  { skipNullProperties: false },
) {
  @ApiPropertyOptional({ description: 'Opaque revision from the product being edited' })
  @ValidateIf((_, revision: unknown) => revision !== undefined)
  @Matches(productRevision)
  expectedRevision?: string;
}
