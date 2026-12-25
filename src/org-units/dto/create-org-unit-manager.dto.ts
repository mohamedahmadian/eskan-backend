import { Transform } from 'class-transformer';
import { IsOptional, IsString, MinLength, ValidateIf } from 'class-validator';
import { emptyToNull } from '../../common/dto-transform';
import { normalizeNationalId } from '../../common/national-id';
import { normalizeMobile } from '../../common/phone';

export class CreateOrgUnitManagerDto {
  @IsString()
  @MinLength(1)
  firstName: string;

  @IsString()
  @MinLength(1)
  lastName: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeMobile(value) : value,
  )
  @IsString()
  @MinLength(10)
  phone: string;

  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeNationalId(value) || null : emptyToNull(value),
  )
  @ValidateIf((_, value) => value != null)
  @IsString()
  nationalId?: string | null;

  @IsString()
  @MinLength(8)
  password: string;
}
