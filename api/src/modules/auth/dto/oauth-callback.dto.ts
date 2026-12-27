import { IsNotEmpty, IsString, IsUrl } from 'class-validator';

export class OAuthCallbackDto {
  @IsString()
  @IsNotEmpty()
  code: string;

  @IsString()
  @IsNotEmpty()
  state: string;

  @IsUrl({ require_tld: false })
  redirectUri: string;
}
