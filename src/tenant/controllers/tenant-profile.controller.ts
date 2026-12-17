import { Body, Controller, Get, Put, Request, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { PolicyGuard } from '../../iam/guards/policy.guard';
import { Roles } from '../../iam/decorators/roles.decorator';
import { PlatformRole } from '../../iam/enums/platform-role.enum';
import type { AuthenticatedRequest } from '../../common/types';
import { TenantProfileService } from '../services/tenant-profile.service';
import { UpdateTenantProfileDto } from '../dto/tenant-profile.dto';

/**
 * ADR 0035 D4: setup step 1, the firm profile. The firm is always the
 * caller's (`req.user.tenantId` from the verified JWT); no route here takes a
 * tenant id. An impersonating operator cannot PUT (the global read-only guard
 * refuses non-GET under impersonation); the operator's own route
 * (`PUT /platform/tenants/:id/profile`, D2) is not in this slice.
 */
@Controller('tenant/profile')
@ApiTags('tenant')
@UseGuards(AuthGuard('jwt'), PolicyGuard)
@ApiBearerAuth('JWT-auth')
export class TenantProfileController {
  constructor(private readonly profiles: TenantProfileService) {}

  @Get()
  @ApiOperation({ summary: "The caller firm's profile (any member: documents they generate print it)" })
  @ApiResponse({ status: 200, description: 'Profile; version 0 and nulls when none has been saved' })
  get(@Request() req: AuthenticatedRequest) {
    return this.profiles.get(req.user.tenantId);
  }

  @Put()
  @Roles(PlatformRole.FIRM_ADMIN)
  @ApiOperation({ summary: 'Replace the firm profile (firm admin). Send the version you read; 0 for the first save.' })
  @ApiResponse({ status: 200, description: 'Saved; the new profile' })
  @ApiResponse({ status: 400, description: 'Invalid field, or a registration scheme the firm is not asked for' })
  @ApiResponse({ status: 409, description: 'MER-RES-0005: stale version' })
  put(@Request() req: AuthenticatedRequest, @Body() dto: UpdateTenantProfileDto) {
    return this.profiles.put(req.user.tenantId, dto, req.user);
  }
}
