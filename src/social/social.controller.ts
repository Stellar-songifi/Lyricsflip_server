import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Body,
  Headers,
  Post,
  Query,
} from '@nestjs/common';
import { GetUser } from '../auth/decorators/user.decorator';
import { User } from '../users/entities/user.entity';
import { FriendListQuery, SocialService } from './social.service';

@Controller()
export class SocialController {
  constructor(private readonly social: SocialService) {}

  @Get('friends')
  listFriends(@GetUser() user: User, @Query() query: FriendListQuery) {
    return this.social.listFriends(user.id, query);
  }

  @Delete('friends/:id')
  @HttpCode(204)
  removeFriend(@GetUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.social.removeFriend(user.id, id);
  }

  @Post('friends/:id')
  @HttpCode(204)
  requestFriend(@GetUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.social.requestFriend(user.id, id);
  }

  @Post('friends/:id/accept')
  @HttpCode(204)
  acceptFriend(@GetUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.social.acceptFriend(user.id, id);
  }

  @Post('matchmaking/queue')
  enqueue(
    @GetUser() user: User,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Body() body?: { operationId?: string; category?: string },
  ) {
    // R4-065: the client sends the same key on every retry of one join.
    // R4-066: optional category ("Rock", "Hip Hop", ...); omit for any.
    return this.social.enqueue(
      user.id,
      idempotencyKey || body?.operationId,
      body?.category,
    );
  }

  @Get('matchmaking/queue')
  queueStatus(@GetUser() user: User) {
    return this.social.queueStatus(user.id);
  }

  @Delete('matchmaking/queue')
  @HttpCode(204)
  dequeue(@GetUser() user: User) {
    return this.social.dequeue(user.id);
  }
}
