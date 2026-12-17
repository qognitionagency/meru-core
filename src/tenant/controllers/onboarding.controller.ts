import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Request, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { PolicyGuard } from '../../iam/guards/policy.guard';
import { Roles } from '../../iam/decorators/roles.decorator';
import { PlatformRole } from '../../iam/enums/platform-role.enum';
import type { AuthenticatedRequest } from '../../common/types';
import { OnboardingService } from '../onboarding/onboarding.service';
import { SkipOnboardingStepDto } from '../dto/onboarding.dto';

/**
 * ADR 0035 D3, D9, D12: the firm setup wizard's resume read and step actions.
 * `firm_admin` only, every route (D2: "All writes are firm_admin only"; the
 * resume read too, D3). The firm is the caller's from the verified JWT; no
 * route takes a tenant id. Every answer is the current status body.
 */
@Controller('tenant/onboarding')
@ApiTags('tenant')
@UseGuards(AuthGuard('jwt'), PolicyGuard)
@Roles(PlatformRole.FIRM_ADMIN)
@ApiBearerAuth('JWT-auth')
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Get()
  @Roles(PlatformRole.FIRM_ADMIN)
  @ApiOperation({ summary: 'Setup status, derived from saved data (firm admin)' })
  status(@Request() req: AuthenticatedRequest) {
    return this.onboarding.statusFor(req.user.tenantId);
  }

  @Post('steps/modules/confirm')
  @Roles(PlatformRole.FIRM_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm the module selection (no body)' })
  confirmModules(@Request() req: AuthenticatedRequest) {
    return this.onboarding.confirmModules(req.user.tenantId, req.user);
  }

  @Post('steps/:key/skip')
  @Roles(PlatformRole.FIRM_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Skip an optional step, with a reason' })
  @ApiResponse({ status: 400, description: 'MER-VAL-0001: unknown step, or one that cannot be skipped' })
  skip(@Request() req: AuthenticatedRequest, @Param('key') key: string, @Body() dto: SkipOnboardingStepDto) {
    return this.onboarding.skip(req.user.tenantId, key, dto, req.user);
  }

  @Post('steps/:key/unskip')
  @Roles(PlatformRole.FIRM_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Undo a skip' })
  unskip(@Request() req: AuthenticatedRequest, @Param('key') key: string) {
    return this.onboarding.unskip(req.user.tenantId, key, req.user);
  }

  @Post('complete')
  @Roles(PlatformRole.FIRM_ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete setup' })
  @ApiResponse({ status: 409, description: 'MER-TENANT-0014: details.steps lists required steps not saved' })
  complete(@Request() req: AuthenticatedRequest) {
    return this.onboarding.complete(req.user.tenantId, req.user);
  }
}
