import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsMongoId,
  IsObject,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MAX_RECEIPT } from '../stock-receipts/stock-receipt.dto';
import { isCivilDate } from './civil-validity';

const lot = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;

class Declaration {
  @ValidateIf((_o, v) => v !== undefined)
  @Matches(lot)
  lot?: string;

  @ValidateIf((_o, v) => v !== undefined)
  @Matches(date)
  expiry?: string;
}

export class TraceReceiptDto {
  @IsMongoId()
  productId: string;

  @IsMongoId()
  locationId: string;

  @IsInt()
  @Min(1)
  @Max(MAX_RECEIPT)
  quantity: number;

  @ValidateIf((_o, v) => v !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => Declaration)
  label?: Declaration;

  @ValidateIf((_o, v) => v !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => Declaration)
  document?: Declaration;
}

export class RegularizeReceiptDto {
  @Matches(lot)
  lot: string;

  @Matches(date)
  expiry: string;

  @IsString()
  @Length(1, 240)
  @Matches(/^(?=.*\S)[^\p{Cc}]+$/u)
  reason: string;
}

export class SimulateNoticeDto {
  @IsIn(['failure', 'acceptance'])
  result: 'failure' | 'acceptance';
}

export class ConfigureExpiryZoneDto {
  @IsString()
  @Length(1, 100)
  timeZone: string;
}

export function civilExpiry(value?: string) {
  if (value === undefined) return null;
  if (!isCivilDate(value)) throw new BadRequestException('Invalid civil expiry');
  return value;
}

export function traceDecision(dto: TraceReceiptDto, today: string | null) {
  const label = { lot: dto.label?.lot ?? null, expiry: civilExpiry(dto.label?.expiry) };
  const document = { lot: dto.document?.lot ?? null, expiry: civilExpiry(dto.document?.expiry) };
  const reasons: string[] = [];
  if (!label.lot || !document.lot || !label.expiry || !document.expiry) reasons.push('missing');
  if (
    (label.lot && document.lot && label.lot !== document.lot) ||
    (label.expiry && document.expiry && label.expiry !== document.expiry)
  ) {
    reasons.push('divergent');
  }
  if (!isCivilDate(today)) reasons.push('expiry_unavailable');
  else if ([label.expiry, document.expiry].some((v) => v && v < today)) reasons.push('expired');
  return { label, document, reasons };
}
