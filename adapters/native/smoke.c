#include "memoed.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>
int main(void) {
    const char *request="{\"schemaVersion\":1,\"operation\":\"check_answer\",\"records\":[],\"claim\":{\"placeId\":\"gangmun\",\"visited\":false,\"sources\":[]}}";
    memoed_result_v1 size=memoed_process_v1((const uint8_t*)request,strlen(request),NULL,0);
    assert(size.status==3 && size.len>0 && size.len<=MEMOED_MAX_OUTPUT_BYTES);
    uint8_t *output=(uint8_t*)malloc(size.len+1);assert(output);
    memoed_result_v1 result=memoed_process_v1((const uint8_t*)request,strlen(request),output,size.len);
    assert(result.status==0 && result.len==size.len);output[result.len]=0;
    assert(strstr((char*)output,"insufficient_evidence"));free(output);
    return 0;
}
