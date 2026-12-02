import type {
	CastAddMessage,
	UserDataAddMessage,
	UserNameProof,
	VerificationAddAddressMessage,
} from "@farcaster/core";

export type {
	CastAddMessage,
	UserDataAddMessage,
	UserNameProof,
	VerificationAddAddressMessage,
};

export type PaginatedMessagesResponse<T> = {
	messages: T[];
	nextPageToken?: string;
};
