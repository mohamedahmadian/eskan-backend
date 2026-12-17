import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  containsInsensitive,
  normalizeSearchDigits,
  paginatedResult,
  paginationArgs,
} from '../common/pagination';
import {
  isValidIranianNationalId,
  normalizeNationalId,
} from '../common/national-id';
import { currentJalaliYear } from '../common/jalali-year';
import { resolveSortOrder } from '../common/sort-query';
import {
  IssuedLicenseStatus,
  Prisma,
} from '../generated/prisma/client';
import {
  CaravanStatus,
  isCaravanActive,
  withCaravanActiveFlag,
} from '../caravans/caravan-status';
import { PrismaService } from '../prisma/prisma.service';
import { CreateIssuedLicenseDto } from './dto/create-issued-license.dto';
import {
  FindIssuedLicensesQueryDto,
  LookupCaravanManagerQueryDto,
} from './dto/find-issued-licenses-query.dto';

const personSelect = {
  id: true,
  fullName: true,
  firstName: true,
  lastName: true,
  nationalId: true,
  phone: true,
  status: true,
} satisfies Prisma.UserSelect;

const geoSelect = {
  id: true,
  nameFa: true,
  nameEn: true,
} satisfies Prisma.CitySelect;

const managerLookupSelect = {
  ...personSelect,
  photoId: true,
  city: {
    select: {
      ...geoSelect,
      provinceId: true,
      province: { select: geoSelect },
    },
  },
} satisfies Prisma.UserSelect;

const caravanLookupSelect = {
  id: true,
  name: true,
  officeAddress: true,
  officePhone: true,
  licenseNumber: true,
  foundedYear: true,
  status: true,
  city: {
    select: {
      ...geoSelect,
      provinceId: true,
      province: {
        select: {
          ...geoSelect,
          countryId: true,
        },
      },
    },
  },
} satisfies Prisma.CaravanSelect;

const licenseInclude = {
  manager: { select: personSelect },
  issuer: {
    select: {
      ...personSelect,
      issuingOrganization: {
        select: { id: true, name: true, phone: true },
      },
    },
  },
  approvedBy: { select: personSelect },
  revokedBy: { select: personSelect },
  organization: { select: { id: true, name: true, phone: true } },
  caravan: { select: caravanLookupSelect },
} satisfies Prisma.IssuedLicenseInclude;

type LicenseRecord = Prisma.IssuedLicenseGetPayload<{
  include: typeof licenseInclude;
}>;

@Injectable()
export class IssuedLicensesService {
  constructor(private readonly prisma: PrismaService) {}

  async lookupManager(query: LookupCaravanManagerQueryDto) {
    const q = query.q?.trim();
    if (!q) {
      throw new BadRequestException('نام، کد ملی یا نام کاروان را وارد کنید');
    }

    const nationalId = isValidIranianNationalId(q)
      ? normalizeNationalId(q)
      : undefined;
    const digits = normalizeSearchDigits(q);
    const activeCaravan = { status: CaravanStatus.ACTIVE };
    const textMatch = [
      { firstName: containsInsensitive(q) },
      { lastName: containsInsensitive(q) },
      { fullName: containsInsensitive(q) },
      {
        managedCaravans: {
          some: { ...activeCaravan, name: containsInsensitive(q) },
        },
      },
      ...(digits.length >= 3
        ? [{ nationalId: containsInsensitive(digits) }]
        : []),
    ] satisfies Prisma.UserWhereInput[];

    const managers = await this.prisma.user.findMany({
      where: {
        userRoles: { some: { role: { code: 'CARAVAN_MANAGER' } } },
        OR: nationalId ? [{ nationalId }] : textMatch,
      },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
      take: 50,
      select: {
        ...managerLookupSelect,
        managedCaravans: {
          where: activeCaravan,
          orderBy: { name: 'asc' },
          select: caravanLookupSelect,
        },
      },
    });

    const items = managers
      .map(({ managedCaravans, ...person }) => ({
        manager: person,
        caravans: managedCaravans.map(withCaravanActiveFlag),
      }))
      .filter((item) => nationalId || item.caravans.length > 0);

    if (!items.length) {
      throw new NotFoundException(
        nationalId
          ? 'مدیر کاروان با این کد ملی یافت نشد'
          : 'مدیر کاروان یا کاروان فعالی با این مشخصات یافت نشد',
      );
    }

    return { items };
  }

  async findAll(query: FindIssuedLicensesQueryDto) {
    const { page, pageSize, skip, take } = paginationArgs(query);
    const where = this.listWhere(query);
    const orderBy = this.listOrderBy(query);
    const [items, total] = await Promise.all([
      this.prisma.issuedLicense.findMany({
        where,
        include: licenseInclude,
        orderBy,
        skip,
        take,
      }),
      this.prisma.issuedLicense.count({ where }),
    ]);
    return paginatedResult(
      items.map((item) => this.serialize(item)),
      total,
      page,
      pageSize,
    );
  }

  async findOne(id: string) {
    const item = await this.prisma.issuedLicense.findFirst({
      where: { id },
      include: licenseInclude,
    });
    if (!item) {
      throw new NotFoundException('مجوز یافت نشد');
    }
    return this.serialize(item);
  }

  async create(dto: CreateIssuedLicenseDto, issuerUserId: string) {
    const caravan = await this.prisma.caravan.findFirst({
      where: { id: dto.caravanId },
      select: { id: true, managerUserId: true, status: true },
    });
    if (!caravan) {
      throw new BadRequestException('کاروان انتخاب‌شده یافت نشد');
    }
    if (!isCaravanActive(caravan.status)) {
      throw new BadRequestException('فقط برای کاروان فعال می‌توان مجوز صادر کرد');
    }
    if (!caravan.managerUserId) {
      throw new BadRequestException('این کاروان مدیر ندارد');
    }

    const manager = await this.prisma.user.findFirst({
      where: { id: caravan.managerUserId },
      select: { id: true },
    });
    if (!manager) {
      throw new BadRequestException('مدیر کاروان انتخاب‌شده معتبر نیست');
    }

    await this.assertFile(dto.fileId);

    const issuer = await this.prisma.user.findUnique({
      where: { id: issuerUserId },
      select: { issuingOrganizationId: true },
    });
    if (!issuer) {
      throw new BadRequestException('کاربر صادرکننده معتبر نیست');
    }

    const issuedAt = parseDateOnly(dto.issuedAt);
    if (!issuedAt) {
      throw new BadRequestException('تاریخ صدور معتبر نیست');
    }

    const autoApprove = await this.shouldAutoApproveLicenses();
    const item = await this.prisma.issuedLicense.create({
      data: {
        managerUserId: manager.id,
        caravanId: dto.caravanId,
        issuerUserId,
        organizationId: issuer.issuingOrganizationId,
        description: dto.description?.trim() || null,
        issuedAt,
        fileId: dto.fileId ?? null,
        status: autoApprove
          ? IssuedLicenseStatus.APPROVED
          : IssuedLicenseStatus.ISSUED,
        ...(autoApprove
          ? { approvedAt: new Date(), approvedById: issuerUserId }
          : {}),
      },
      include: licenseInclude,
    });
    return this.serialize(item);
  }

  private async shouldAutoApproveLicenses() {
    const year = currentJalaliYear();
    const settings = await this.prisma.receptionSettings.findUnique({
      where: { year },
      select: { caravanAutoApproveLicenses: true },
    });
    return Boolean(settings?.caravanAutoApproveLicenses);
  }

  async approve(id: string, approvedById: string) {
    const current = await this.prisma.issuedLicense.findFirst({
      where: { id },
      select: { id: true, status: true },
    });
    if (!current) {
      throw new NotFoundException('مجوز یافت نشد');
    }
    if (current.status === IssuedLicenseStatus.REVOKED) {
      throw new BadRequestException('مجوز ابطال‌شده قابل تأیید نیست');
    }
    if (current.status === IssuedLicenseStatus.APPROVED) {
      throw new BadRequestException('این مجوز قبلاً تأیید شده است');
    }

    const item = await this.prisma.issuedLicense.update({
      where: { id },
      data: {
        status: IssuedLicenseStatus.APPROVED,
        approvedAt: new Date(),
        approvedById,
      },
      include: licenseInclude,
    });
    return this.serialize(item);
  }

  async revoke(id: string, revokedById: string) {
    const current = await this.prisma.issuedLicense.findFirst({
      where: { id },
      select: { id: true, status: true },
    });
    if (!current) {
      throw new NotFoundException('مجوز یافت نشد');
    }
    if (current.status === IssuedLicenseStatus.REVOKED) {
      throw new BadRequestException('این مجوز قبلاً ابطال شده است');
    }

    const item = await this.prisma.issuedLicense.update({
      where: { id },
      data: {
        status: IssuedLicenseStatus.REVOKED,
        revokedAt: new Date(),
        revokedById,
      },
      include: licenseInclude,
    });
    return this.serialize(item);
  }

  private listWhere(
    query: FindIssuedLicensesQueryDto,
  ): Prisma.IssuedLicenseWhereInput {
    const filters: Prisma.IssuedLicenseWhereInput[] = [];
    if (query.status) {
      filters.push({ status: query.status });
    }
    if (query.caravanId) {
      filters.push({ caravanId: query.caravanId });
    }
    if (query.managerUserId) {
      filters.push({ managerUserId: query.managerUserId });
    }
    if (query.issuedAt) {
      const issuedAt = parseDateOnly(query.issuedAt);
      if (issuedAt) {
        filters.push({ issuedAt });
      }
    }
    if (query.q) {
      filters.push({
        OR: [
          { description: containsInsensitive(query.q) },
          { manager: { fullName: containsInsensitive(query.q) } },
          { manager: { nationalId: containsInsensitive(query.q) } },
          { manager: { phone: containsInsensitive(query.q) } },
          { caravan: { name: containsInsensitive(query.q) } },
          { caravan: { licenseNumber: containsInsensitive(query.q) } },
          { issuer: { fullName: containsInsensitive(query.q) } },
          { approvedBy: { fullName: containsInsensitive(query.q) } },
          { revokedBy: { fullName: containsInsensitive(query.q) } },
          { organization: { name: containsInsensitive(query.q) } },
        ],
      });
    }
    if (!filters.length) {
      return {};
    }
    return filters.length === 1 ? filters[0] : { AND: filters };
  }

  private listOrderBy(
    query: FindIssuedLicensesQueryDto,
  ): Prisma.IssuedLicenseOrderByWithRelationInput[] {
    const dir = query.sortDir;
    // issuedAt is DATE-only; list cell shows createdAt time — same-day order must follow it
    if (query.sortBy === 'issuedAt' && (dir === 'asc' || dir === 'desc')) {
      return [{ issuedAt: dir }, { createdAt: dir }, { id: 'asc' }];
    }
    return resolveSortOrder<Prisma.IssuedLicenseOrderByWithRelationInput>(
      query.sortBy,
      query.sortDir,
      {
        status: (d) => ({ status: d }),
        manager: (d) => ({ manager: { fullName: d } }),
        caravan: (d) => ({ caravan: { name: d } }),
        createdAt: (d) => ({ createdAt: d }),
      },
      [{ issuedAt: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
    );
  }

  private async assertFile(fileId?: string | null) {
    if (!fileId) {
      return;
    }
    const image = await this.prisma.storedImage.findUnique({
      where: { id: fileId },
      select: { id: true },
    });
    if (!image) {
      throw new BadRequestException('فایل مجوز معتبر نیست');
    }
  }

  private serialize(item: LicenseRecord) {
    const { issuingOrganization, ...issuer } = item.issuer;
    return {
      id: item.id,
      managerUserId: item.managerUserId,
      caravanId: item.caravanId,
      issuerUserId: item.issuerUserId,
      organizationId: item.organizationId ?? issuingOrganization?.id ?? null,
      description: item.description,
      issuedAt: toDateOnly(item.issuedAt),
      status: item.status,
      revokedAt: item.revokedAt?.toISOString() ?? null,
      revokedById: item.revokedById,
      approvedAt: item.approvedAt?.toISOString() ?? null,
      approvedById: item.approvedById,
      fileId: item.fileId,
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
      manager: item.manager,
      issuer,
      approvedBy: item.approvedBy,
      revokedBy: item.revokedBy,
      organization: item.organization ?? issuingOrganization ?? null,
      caravan: withCaravanActiveFlag(item.caravan),
    };
  }
}

function parseDateOnly(value?: string | null) {
  if (value == null || value === '') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  return new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`);
}

function toDateOnly(value: Date) {
  return value.toISOString().slice(0, 10);
}
