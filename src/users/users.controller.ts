import { CreatePlayerReportDto } from '../moderation/player-report.dto';
import {
  Controller,
  Get,
  Post,
  HttpCode,
  HttpStatus,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  UseInterceptors,
  ParseUUIDPipe,
  SerializeOptions,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UsersService } from './users.service';
import { exportThrottle } from '../common/throttler/throttle.config';
import { AdminUpdateUserDto, UpdateProfileDto } from './dto/update-user.dto';
import { UpdateUserPreferencesDto } from './dto/update-user-preferences.dto';
import { LeaderboardQueryDto } from './dto/leaderboard-query.dto';
import { PublicUserDto } from './dto/public-user.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { User } from './entities/user.entity';
import { UserGroup } from './user-serialization';
import { GetUser } from '../auth/decorators/user.decorator';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/roles/roles.decorator';
import { Role } from '../auth/roles/role.enum';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AuditInterceptor } from '../audit/audit.interceptor';
import { Audited } from '../audit/decorators/audited.decorator';
import { PushService } from '../push/push.service';
import { CreatePushSubscriptionDto } from '../push/dto/create-push-subscription.dto';

// Accounts are created through POST /auth/signup; there is no POST /users.
@ApiTags('users')
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly pushService: PushService,
  ) {}

  @Get()
  @Roles(Role.Admin)
  @SerializeOptions({ groups: [UserGroup.ADMIN] })
  @ApiOperation({ summary: 'List all users (admin only)' })
  @ApiResponse({ status: 200, description: 'List of users.' })
  @ApiResponse({ status: 400, description: 'Invalid pagination values.' })
  @ApiResponse({ status: 403, description: 'Not an admin.' })
  findAll(@Query() { limit, offset }: PaginationQueryDto) {
    return this.usersService.findAll(limit, offset);
  }

  @Get('me/referrals')
  @ApiOperation({ summary: 'Get your referral code and signup count' })
  getMyReferrals(@GetUser() user: User) {
    return this.usersService.getReferrals(user.id);
  }

  /**
   * GET /users/me - Rich self-service profile.
   * Returns the profile plus levelTitle, the linked wallet, the balance
   * summary and stats. Declared before `:id` so `me` is not treated as an ID.
   */
  @Get('me')
  @ApiOperation({ summary: 'Get your own rich profile' })
  @ApiResponse({
    status: 200,
    description: 'Profile with level, wallet, balance and stats.',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  getMe(@GetUser() user: User) {
    return this.usersService.getSelfProfile(user.id);
  }

  @Get('me/balance')
  @ApiOperation({ summary: 'Get your current LYRIC balance' })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      required: ['stroops', 'display'],
      properties: { stroops: { type: 'string' }, display: { type: 'string' } },
    },
  })
  getBalance(@GetUser() user: User) {
    return this.usersService.getUserTokenBalance(user.id);
  }

  @Get('me/rank')
  @ApiOperation({ summary: 'Get your current leaderboard rank' })
  @ApiResponse({
    status: 200,
    schema: {
      type: 'object',
      required: ['rank'],
      properties: {
        rank: {
          nullable: true,
          type: 'integer',
          description: 'Null when the account is not part of the ranked population.',
        },
      },
    },
  })
  getRank(@GetUser() user: User) {
    return this.usersService.getMyRank(user.id);
  }

  /**
   * POST /users/me/push-subscriptions - Register a Web Push subscription
   * (VAPID) and/or an FCM/APNs device token for mobile push. Declared before
   * `:id` so `me` is not treated as an ID.
   */
  @Post('me/push-subscriptions')
  @ApiOperation({ summary: 'Register a push subscription' })
  @ApiResponse({ status: 201, description: 'Subscription registered.' })
  @ApiResponse({ status: 400, description: 'Invalid subscription payload.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  registerPushSubscription(
    @GetUser() user: User,
    @Body() dto: CreatePushSubscriptionDto,
  ) {
    return this.pushService.registerSubscription(user.id, dto);
  }

  @Get('profile')
  @ApiOperation({ summary: 'Get user profile (alias of /users/me)' })
  @ApiResponse({
    status: 200,
    description: 'Profile with level, wallet, balance and stats.',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  getProfile(@GetUser() user: User) {
    return this.usersService.getSelfProfile(user.id);
  }

  /**
   * PATCH /users/me - Update the current user's own account.
   * Declared before `:id` so `me` is not treated as an ID.
   */
  @Patch('me')
  @SerializeOptions({ groups: [UserGroup.SELF] })
  @ApiOperation({ summary: 'Update your own account' })
  @ApiResponse({ status: 200, description: 'Account updated.' })
  @ApiResponse({ status: 400, description: 'Invalid profile data.' })
  @ApiResponse({ status: 409, description: 'Username already exists.' })
  updateMe(@GetUser() user: User, @Body() updateProfileDto: UpdateProfileDto) {
    return this.usersService.update(user.id, updateProfileDto);
  }

  /**
   * DELETE /users/me - Delete the current user's own account.
   * Requires re-authentication via the current password. The account is
   * anonymized and deactivated; anonymized wager records are retained for
   * financial/audit purposes (see issue #130).
   */
  /** DELETE /users/me - Delete the current user's own account. */
  @Delete('me')
  @ApiOperation({ summary: 'Delete your own account' })
  @ApiResponse({ status: 200, description: 'Account deleted and anonymized.' })
  @ApiResponse({ status: 401, description: 'Re-authentication failed.' })
  @ApiResponse({ status: 409, description: 'An active wager is in progress.' })
  removeMe(@GetUser() user: User, @Body() deleteAccountDto: DeleteAccountDto) {
    return this.usersService.deleteAccount(user.id, deleteAccountDto.password);
  }

  /**
   * GET /users/me/export - Export the current user's data as a JSON bundle.
   * Declared before `:id` so `me` is not treated as an ID.
   */
  @Throttle(exportThrottle)
  @Get('me/export')
  @ApiOperation({ summary: 'Export your own data' })
  @ApiResponse({
    status: 200,
    description:
      'Profile, game history, game sessions and rounds, wagers, daily challenge attempts, rooms, login sessions, notifications, audit entries and lyrics added.',
  })
  @ApiResponse({ status: 429, description: 'Too many export requests.' })
  @ApiResponse({
    status: 500,
    description: 'Export failed; no partial data is returned.',
  })
  exportMe(@GetUser() user: User) {
    return this.usersService.exportData(user.id);
  }

  /**
   * PATCH /users/preferences - Update user preferences
   * Updates the current user's music genre and decade preferences
   */
  @Patch('preferences')
  @ApiOperation({ summary: 'Update user preferences' })
  @ApiResponse({
    status: 200,
    description: 'User preferences updated successfully.',
  })
  @ApiResponse({ status: 400, description: 'Invalid preference data.' })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  async updatePreferences(
    @GetUser() user: User,
    @Body() updatePreferencesDto: UpdateUserPreferencesDto,
  ) {
    const updatedUser = await this.usersService.updatePreferences(
      user.id,
      updatePreferencesDto,
    );
    return {
      message: 'Preferences updated successfully',
      preferences: {
        preferredGenre: updatedUser.preferredGenre,
        preferredDecade: updatedUser.preferredDecade,
      },
    };
  }

  /**
   * GET /users/preferences - Get user preferences
   * Returns the current user's music preferences
   */
  @Get('preferences')
  @ApiOperation({ summary: 'Get user preferences' })
  @ApiResponse({
    status: 200,
    description: 'User preferences retrieved successfully.',
  })
  @ApiResponse({ status: 401, description: 'Unauthorized.' })
  async getUserPreferences(@GetUser() user: User) {
    const preferences = await this.usersService.getUserPreferences(user.id);
    return {
      preferences,
    };
  }

  /**
   * GET /users/leaderboard - Public leaderboard ranked by xp, level or username.
   * Supports weekly/monthly/all-time periods and genre filtering, excludes
   * inactive (and optionally admin) accounts, and includes the caller's rank
   * when authenticated. Declared before `@Get(':id')` so the literal path is
   * not swallowed by the wildcard route.
   */
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Get('leaderboard')
  @ApiOperation({ summary: 'Get the public user leaderboard' })
  @ApiResponse({
    status: 200,
    description: 'Ranked users with pagination meta and caller rank.',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid pagination, sort, order, period or genre.',
  })
  getLeaderboard(@Query() query: LeaderboardQueryDto, @GetUser() user?: User) {
    // Read the caller id from the decorated user, or from the request's user
    // when a caller (unit tests) passes the request object itself.
    const callerId = user?.id ?? (user as { user?: { id?: string } })?.user?.id;
    return this.usersService.getLeaderboard({
      limit: query.limit ?? 10,
      offset: query.offset ?? 0,
      sort: query.sort,
      order: query.order,
      period: query.period,
      genre: query.genre,
      includeAdmins: query.includeAdmins,
      userId: callerId,
    });
  }

  /**
   * GET /users/:username/public - Safe public profile for opponents and
   * leaderboard entries. Exposes only deliberately public fields.
   * Declared before `@Get(':id')` so the literal `public` segment is not
   * swallowed by the wildcard route.
   */
  @Public()
  @Get(':username/public')
  @ApiOperation({ summary: 'Get a user’s public profile by username' })
  @ApiResponse({
    status: 200,
    description: 'Public user data.',
    type: PublicUserDto,
  })
  @ApiResponse({
    status: 404,
    description: 'No active user with that username (case-insensitive).',
  })
  findPublicByUsername(
    @Param('username') username: string,
  ): Promise<PublicUserDto> {
    return this.usersService.findPublicProfile(username);
  }

  @Get(':id')
  @Roles(Role.Admin)
  @ApiOperation({ summary: 'Get a user by ID (admin only)' })
  @ApiResponse({ status: 200, description: 'Full user data.' })
  @ApiResponse({ status: 403, description: 'Not an admin.' })
  async findOne(@Param('id', ParseUUIDPipe) id: string): Promise<User> {
    return this.usersService.findOne(id);
  }

  @Post(':id/report')
  @UseInterceptors(AuditInterceptor)
  @Audited({ action: 'user.player.report', targetType: 'user' })
  reportPlayer(
    @GetUser() user: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() report: CreatePlayerReportDto,
  ) {
    return this.usersService.reportPlayer(user.id, id, report);
  }

  @Post(':id/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  block(@GetUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.blockPlayer(user.id, id);
  }

  @Delete(':id/block')
  @HttpCode(HttpStatus.NO_CONTENT)
  unblock(@GetUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.unblockPlayer(user.id, id);
  }

  @Patch(':id')
  @Roles(Role.Admin)
  @UseInterceptors(AuditInterceptor)
  @SerializeOptions({ groups: [UserGroup.ADMIN] })
  @ApiOperation({ summary: 'Update any user by ID (admin only)' })
  @ApiResponse({ status: 200, description: 'User updated.' })
  @ApiResponse({ status: 403, description: 'Not an admin.' })
  @ApiResponse({
    status: 409,
    description: 'The last active admin cannot be demoted or deactivated.',
  })
  @Audited({ action: 'admin.user.update', targetType: 'user' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateUserDto: AdminUpdateUserDto,
  ) {
    return this.usersService.update(id, updateUserDto);
  }

  @Delete(':id')
  @Roles(Role.Admin)
  @UseInterceptors(AuditInterceptor)
  @ApiOperation({ summary: 'Delete any user by ID (admin only)' })
  @ApiResponse({ status: 200, description: 'User deleted.' })
  @ApiResponse({ status: 403, description: 'Not an admin.' })
  @ApiResponse({
    status: 409,
    description:
      'The last active admin cannot be deleted or has an active wager.',
  })
  @Audited({ action: 'admin.user.delete', targetType: 'user' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.remove(id);
  }
}
    description: 'No active user with that username (case-insensit
